import { randomUUID } from 'node:crypto';
import { Op, Transaction } from 'sequelize';
import { ConflictError, NotFoundError, ValidationError } from '../../../../../shared/errors/app.error';
import { businessDate } from '../../../../../shared/utils/business-date';
import { lockAbsenceSchedule, withAbsenceTenant } from '../../../../attendance/infrastructure/persistence/repositories/sequelize-absence.repository';
import { PayrollEmployeeResultModel, PayrollPeriodModel, PayrollRunModel } from '../../../../payroll/infrastructure/persistence/models/payroll.models';
import { cents, hash, money, signedCents } from '../../../../payroll/domain/payroll-result';
import { PayslipModel } from '../../../../payslips/infrastructure/persistence/models/payslips.models';
import { assertCompanyAdministrator } from '../../../../tenancy/infrastructure/persistence/readers/company-administrator';
import {
  PayrollPaymentInstructionModel, PayrollPaymentOrderModel, PayrollPaymentOutboxModel,
  PayrollPaymentReturnModel, PayrollPaymentTransactionModel,
} from '../models/payment.models';
import { RecordedPaymentCommand, RecordedPaymentMovement } from '../models/recorded-payment.models';
import { legacyPayrollAdjustments } from '../../../../loans/infrastructure/persistence/repositories/legacy-payroll-adjustments';
import { withRecordTransaction } from '../../../../../shared/infrastructure/persistence/sequelize-record-store';
import type { TransactionalAuditPort } from '../../../../audit/application/ports/audit-engine.ports';

export const recordedMethods = ['BANK_TRANSFER', 'CASH', 'CHEQUE'] as const;
type Method = typeof recordedMethods[number];
type PaymentInput = { paymentDate: string; method: Method; reference: string; idempotencyKey: string };
type PaymentTerms = { paymentDate: string; method: Method | 'UNSPECIFIED'; reference: string };
type ExpectedBalance = { resultId: string; balance: string };
type Entry = { result: PayrollEmployeeResultModel; run: PayrollRunModel };
type Balance = ExpectedBalance & { runId: string; employeeId: string; net: string; paid: string;
  bankPaid: string; excess: boolean; pendingBank: boolean; active: boolean;
  legacyLoanMovements: Array<{ id: string; amount: string }> };

const unresolved = new Set(['SUBMITTED', 'PROCESSING', 'SUBMISSION_UNKNOWN', 'RECONCILIATION_EXCEPTION']);
const isUnresolved = (row: { get(key: string): unknown }) => unresolved.has(String(row.get('status')));
const settled = new Set(['SETTLED', 'RECONCILED', 'RETURNED', 'PARTIALLY_SETTLED']);
const isSettled = (row: { get(key: string): unknown }) => settled.has(String(row.get('status')));
const active = (run: PayrollRunModel) => run.status === 'CLOSED' && run.runType !== 'SIMULATION';
function groupBy<T>(rows: T[], key: (row: T) => unknown) {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const id = String(key(row));
    const group = groups.get(id);
    if (group) group.push(row);
    else groups.set(id, [row]);
  }
  return groups;
}
const movementView = (row: RecordedPaymentMovement) => ({
  id: row.id, resultId: row.resultId, originalId: row.originalId, amount: money(signedCents(String(row.amount))),
  paymentDate: row.paymentDate, method: row.method, reference: row.reference, reason: row.reason, createdBy: row.createdBy,
});

export class RecordedPayrollPayments {
  constructor(private readonly now = () => new Date(), private readonly audit?: TransactionalAuditPort) {}

  async resultBalance(companyId: number, resultId: string) {
    return withAbsenceTenant(companyId, async transaction => {
      const entry = await this.entry(companyId, resultId, transaction);
      const { balances, movements } = await this.readBalances(companyId, [entry], transaction);
      return { ...balances[0], movements: movements.map(movementView) };
    });
  }

  async periodBalances(companyId: number, periodId: string) {
    return withAbsenceTenant(companyId, async transaction => {
      const { entries } = await this.periodEntries(companyId, periodId, transaction);
      return { periodId, balances: (await this.readBalances(companyId, entries, transaction)).balances };
    });
  }

  async documentBalances(companyId: number, run: PayrollRunModel, results: PayrollEmployeeResultModel[], transaction: Transaction) {
    return this.exportBalances(companyId, results.map(result => ({ result, run })), transaction);
  }

  async exportBalances(companyId: number, entries: Entry[], transaction: Transaction,
    options?: { requireCompleteEvidence?: boolean }) {
    return (await this.readBalances(companyId, entries, transaction, false, options?.requireCompleteEvidence)).balances;
  }

  record(companyId: number, actor: number, resultId: string, input: PaymentInput & { amount: string }) {
    const amount = cents(input.amount);
    if (amount <= 0n) throw new ValidationError('O montante deve ser superior a zero.');
    const terms = this.terms(input);
    return this.command(companyId, actor, input.idempotencyKey,
      { operation: 'record', resultId, amount: money(amount), ...terms }, async transaction => {
        const entry = await this.entry(companyId, resultId, transaction, true);
        this.assertPayable(entry.run);
        this.assertDate(terms.paymentDate, entry.run);
        const { balances: [balance] } = await this.readBalances(companyId, [entry], transaction, true);
        this.assertOutstanding(balance, amount);
        const movement = await this.insert(companyId, actor, resultId, money(amount), terms, transaction);
        return { movement: movementView(movement), ...this.applyMovement(balance, amount) };
      });
  }

  reverse(companyId: number, actor: number, movementId: string, input: { reason: string; idempotencyKey: string }) {
    const reason = input.reason.trim();
    if (reason.length < 3 || reason.length > 1000) throw new ValidationError('Indique um motivo de estorno com pelo menos 3 caracteres.');
    return this.command(companyId, actor, input.idempotencyKey, { operation: 'reverse', movementId, reason }, async transaction => {
      const original = await RecordedPaymentMovement.findOne({ where: { companyId, id: movementId }, transaction });
      if (!original) throw new NotFoundError('Pagamento registado');
      const amount = signedCents(String(original.amount));
      if (original.originalId || amount <= 0n) throw new ConflictError('O estorno exige um pagamento original positivo.');
      const entry = await this.entry(companyId, original.resultId, transaction, true);
      this.assertPayable(entry.run);
      if (await RecordedPaymentMovement.findOne({ where: { companyId, originalId: movementId }, transaction }))
        throw new ConflictError('Este pagamento já foi estornado.');
      const { balances: [balance] } = await this.readBalances(companyId, [entry], transaction, true);
      const reversal = await this.insert(companyId, actor, original.resultId, money(-amount), {
        paymentDate: businessDate(this.now()), method: original.method, reference: original.reference,
      }, transaction, { originalId: movementId, reason });
      return { movement: movementView(reversal), ...this.applyMovement(balance, -amount) };
    });
  }

  confirmPeriod(companyId: number, actor: number, periodId: string, input: Omit<PaymentInput, 'method'> &
    { method?: Method; expectedBalances: ExpectedBalance[] }) {
    const terms = this.terms(input, true);
    const expected = input.expectedBalances.map(item => ({ resultId: item.resultId, balance: money(signedCents(item.balance)) }))
      .sort((a, b) => a.resultId.localeCompare(b.resultId));
    if (new Set(expected.map(item => item.resultId)).size !== expected.length)
      throw new ValidationError('A lista de saldos esperados contém entradas repetidas.');
    return this.command(companyId, actor, input.idempotencyKey,
      { operation: 'period', periodId, expected, ...terms }, async transaction => {
        const { entries, period } = await this.periodEntries(companyId, periodId, transaction, true);
        this.assertDate(terms.paymentDate, { year: Number(period.startDate.slice(0, 4)), month: Number(period.startDate.slice(5, 7)) });
        const { balances } = await this.readBalances(companyId, entries, transaction, true);
        if (hash(expected) !== hash(balances.map(({ resultId, balance }) => ({ resultId, balance }))))
          throw new ConflictError('Os saldos do período mudaram. Consulte os saldos e confirme novamente.');
        const outstanding = balances.filter(balance => signedCents(balance.balance) !== 0n);
        for (const balance of outstanding) this.assertOutstanding(balance, signedCents(balance.balance));
        const movements = [];
        for (const balance of outstanding) {
          movements.push(movementView(await this.insert(companyId, actor, balance.resultId, balance.balance, terms, transaction)));
        }
        return { periodId, movements, balances: balances.map(balance => this.applyMovement(balance, signedCents(balance.balance))) };
      });
  }

  private async command<T extends object>(companyId: number, actor: number, key: string, payload: object,
    operation: (transaction: Transaction) => Promise<T>): Promise<T> {
    if (!key.trim() || key.length > 200) throw new ValidationError('Indique uma chave de idempotência.');
    return withAbsenceTenant(companyId, async transaction => {
      await lockAbsenceSchedule(companyId, transaction);
      await assertCompanyAdministrator(companyId, actor, transaction);
      const keyHash = hash(key);
      const requestHash = hash(payload);
      const previous = await RecordedPaymentCommand.findOne({ where: { companyId, keyHash }, transaction });
      if (previous) {
        if (previous.requestHash !== requestHash) throw new ConflictError('A chave de idempotência já foi usada com outros dados.');
        return previous.response as T;
      }
      const response = await operation(transaction);
      const id = randomUUID();
      await RecordedPaymentCommand.create({ id, companyId, keyHash, requestHash, response }, { transaction });
      await PayrollPaymentOutboxModel.create({
        id: randomUUID(), companyId, aggregateId: id, eventType: 'payments.payroll-movement.registered',
        payload: { version: 1, actorUserId: actor, ...payload, response }, publishedAt: null,
      }, { transaction });
      return response;
    });
  }

  private terms(input: Omit<PaymentInput, 'method'> & { method?: Method }, period = false): PaymentTerms {
    const { paymentDate, method } = input;
    const reference = input.reference.trim();
    if (reference.length < 3 || reference.length > 200 || (method === undefined ? !period : !recordedMethods.includes(method)))
      throw new ValidationError('Indique um método válido e uma referência de pagamento com pelo menos 3 caracteres.');
    return { paymentDate, method: method ?? 'UNSPECIFIED', reference };
  }

  private assertDate(date: string, run: Pick<PayrollRunModel, 'year' | 'month'>) {
    const start = `${String(run.year).padStart(4, '0')}-${String(run.month).padStart(2, '0')}-01`;
    const parsed = new Date(`${date}T00:00:00Z`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(parsed.getTime()) ||
        parsed.toISOString().slice(0, 10) !== date || date < start || date > businessDate(this.now()))
      throw new ValidationError('A data de pagamento deve ser real, desde o início do mês da folha até hoje.');
  }

  private assertPayable(run: PayrollRunModel) {
    if (!active(run)) throw new ConflictError('O registo exige um processamento financeiro fechado e activo.');
  }

  private assertOutstanding(balance: Balance, amount: bigint) {
    if (balance.excess) throw new ConflictError('Existe pagamento em excesso. Reconcilie os movimentos antes de continuar.');
    if (balance.pendingBank) throw new ConflictError('Existe um pagamento bancário pendente de confirmação.');
    if (amount <= 0n || amount > signedCents(balance.balance)) throw new ConflictError('O montante excede o saldo a pagar.');
  }

  private applyMovement(balance: Balance, amount: bigint): Balance {
    const paid = signedCents(balance.paid) + amount;
    const remaining = cents(balance.net) - paid;
    return { ...balance, paid: money(paid), balance: money(remaining), excess: remaining < 0n };
  }

  private async insert(companyId: number, actor: number, resultId: string, amount: string,
    terms: PaymentTerms, transaction: Transaction,
    reversal?: { originalId: string; reason: string }) {
    const movement = await RecordedPaymentMovement.create({ id: randomUUID(), companyId, resultId, amount, ...terms,
      originalId: reversal?.originalId ?? null, reason: reversal?.reason ?? null, createdBy: actor }, { transaction });
    if (this.audit) {
      const recorder = this.audit;
      const event = reversal ? 'payroll.payment.reversed' : 'payroll.payment.recorded';
      await withRecordTransaction(transaction, companyId, context => recorder.append({
        eventId: movement.id, eventType: event, action: event, category: 'PAYROLL', severity: 'HIGH', sensitivity: 'SENSITIVE',
        scope: 'TENANT', tenantId: String(companyId), actor: { actorType: 'USER', actorId: String(actor) },
        resource: { resourceType: 'recorded_payroll_payment', resourceId: movement.id },
        outcome: 'SUCCESS', occurredAt: this.now().toISOString(), sourceId: 'recorded-payments',
        metadata: { resultId, originalMovementId: reversal?.originalId, paymentDate: terms.paymentDate, method: terms.method },
        changes: [{ field: 'movementAmount', after: amount }],
      }, context));
    }
    return movement;
  }

  private async entry(companyId: number, resultId: string, transaction: Transaction, lock = false): Promise<Entry> {
    const result = await PayrollEmployeeResultModel.findOne({ where: { companyId, id: resultId }, transaction });
    if (!result) throw new NotFoundError('Resultado salarial');
    const run = await PayrollRunModel.findOne({ where: { companyId, id: result.get('runId') }, transaction,
      ...(lock ? { lock: transaction.LOCK.UPDATE } : {}) });
    if (!run) throw new NotFoundError('Processamento salarial');
    return { result, run };
  }

  private async periodEntries(companyId: number, periodId: string, transaction: Transaction, lock = false) {
    const period = await PayrollPeriodModel.findOne({ where: { companyId, id: periodId }, transaction });
    if (!period) throw new NotFoundError('Período salarial');
    const runs = await PayrollRunModel.findAll({
      where: { companyId, periodId, runType: { [Op.ne]: 'SIMULATION' }, status: { [Op.notIn]: ['ANNULLED', 'CANCELLED'] } },
      order: [['id', 'ASC']], transaction, ...(lock ? { lock: transaction.LOCK.UPDATE } : {}),
    });
    if (runs.some(run => !active(run))) throw new ConflictError('Todos os processamentos financeiros activos do período devem estar fechados.');
    const byRun = new Map(runs.map(run => [run.id, run]));
    const results = runs.length ? await PayrollEmployeeResultModel.findAll({
      where: { companyId, runId: [...byRun.keys()] }, transaction,
    }) : [];
    const employeesByRun = new Map<string, Set<string>>();
    const entries = results.map(result => {
      const run = byRun.get(String(result.get('runId')))!;
      const employeeId = String(result.get('employeeId'));
      const employees = employeesByRun.get(run.id) ?? new Set<string>();
      if (employees.has(employeeId)) throw new ConflictError('Existem resultados duplicados para o mesmo trabalhador.');
      employees.add(employeeId);
      employeesByRun.set(run.id, employees);
      return { result, run };
    });
    if (runs.some(run => {
      const employees = employeesByRun.get(run.id);
      return !employees || employees.size !== run.employeeIds.length || run.employeeIds.some(id => !employees.has(id));
    }))
      throw new ConflictError('A memória de resultados do período está incompleta.');
    entries.sort((a, b) => String(a.result.get('id')).localeCompare(String(b.result.get('id'))));
    return { entries, period };
  }

  private async readBalances(companyId: number, entries: Entry[], transaction: Transaction, lock = false,
    requireCompleteEvidence = false) {
    if (!entries.length) return { balances: [], movements: [] };
    const options = { transaction, ...(lock ? { lock: transaction.LOCK.UPDATE } : {}) };
    const resultIds = entries.map(entry => entry.result.get('id'));
    const movements = await RecordedPaymentMovement.findAll({ where: { companyId, resultId: resultIds },
      order: [['createdAt', 'ASC'], ['id', 'ASC']], ...options });
    const slips = await PayslipModel.findAll({
      where: { companyId, runId: [...new Set(entries.map(entry => entry.run.id))], status: ['VALIDATED', 'PUBLISHED'] }, ...options,
    });
    const instructions = await PayrollPaymentInstructionModel.findAll({ where: { companyId, payrollResultId: resultIds }, ...options });
    const orders = instructions.length ? await PayrollPaymentOrderModel.findAll({
      where: { companyId, instructionId: instructions.map(row => row.get('id')) }, ...options,
    }) : [];
    const payments = orders.length ? await PayrollPaymentTransactionModel.findAll({
      where: { companyId, orderId: orders.map(row => row.get('id')) }, ...options,
    }) : [];
    const returns = payments.length ? await PayrollPaymentReturnModel.findAll({
      where: { companyId, transactionId: payments.map(row => row.get('id')) }, ...options,
    }) : [];
    const movementsByResult = groupBy(movements, row => row.resultId);
    const slipsByResult = groupBy(slips.filter(row => !row.data.isDuplicateCopy && row.data.type !== 'DUPLICATE_COPY'),
      row => row.data.payrollResultId);
    const instructionsByResult = groupBy(instructions, row => row.get('payrollResultId'));
    const ordersByInstruction = groupBy(orders, row => row.get('instructionId'));
    const paymentsByOrder = groupBy(payments, row => row.get('orderId'));
    const returnsByPayment = groupBy(returns, row => row.get('transactionId'));
    const historical = new Map<string, Array<{ id: string; amount: string }>>();
    for (const group of groupBy(entries, ({ run }) => `${run.year}-${run.month}`).values()) {
      const { year, month } = group[0].run;
      const adjusted = await legacyPayrollAdjustments(companyId, year, month,
        group.map(({ result }) => String(result.get('employeeId'))), transaction);
      for (const [resultId, rows] of adjusted) historical.set(resultId, rows);
    }
    const balances = entries.map(({ result, run }): Balance => {
      const resultId = String(result.get('id'));
      const currency = result.get('currency');
      const candidates = slipsByResult.get(resultId) ?? [];
      const published = candidates.filter(row => row.status === 'PUBLISHED');
      const amounts = new Set((published.length ? published : candidates).map(row => {
        const snapshot = row.data.snapshot as { netAmount?: string; currency?: string; payrollResultId?: string } | undefined;
        if (snapshot?.currency !== currency || snapshot?.payrollResultId !== resultId || !snapshot.netAmount)
          throw new ConflictError('A memória do recibo não corresponde ao resultado salarial.');
        return cents(snapshot.netAmount);
      }));
      if (amounts.size > 1) throw new ConflictError('Existem recibos definitivos com líquidos diferentes para esta entrada.');
      const original = cents(String(result.get('netAmount')));
      const legacyLoanMovements = historical.get(resultId) ?? [];
      const legacyDeduction = legacyLoanMovements.reduce((total, item) => total + cents(item.amount), 0n);
      const net = historical.has(resultId) ? original - legacyDeduction : amounts.values().next().value ?? original;
      if (net < 0n) throw new ConflictError('O desconto avulso confirmado excede o líquido original do fecho.');
      if (currency !== 'AOA') throw new ConflictError('O registo salarial exige montantes em kwanzas.');
      const resultInstructions = instructionsByResult.get(resultId) ?? [];
      const resultOrders = resultInstructions.flatMap(row => ordersByInstruction.get(String(row.get('id'))) ?? []);
      const resultPayments = resultOrders.flatMap(row => paymentsByOrder.get(String(row.get('id'))) ?? []);
      const bankPaid = resultPayments.reduce((sum, payment) => {
        const reversals = returnsByPayment.get(String(payment.get('id'))) ?? [];
        if (!payment.get('settledAt')) {
          if (reversals.length) throw new ConflictError('O estorno bancário carece de confirmação do pagamento.');
          return sum;
        }
        if (payment.get('currency') !== currency || reversals.some(row => row.get('currency') !== currency))
          throw new ConflictError('A moeda dos movimentos bancários exige reconciliação.');
        const paid = cents(String(payment.get('amount')));
        const reversed = reversals.reduce((total, row) => total + cents(String(row.get('amount'))), 0n);
        if (reversed > paid) throw new ConflictError('Os estornos bancários excedem a liquidação comprovada.');
        return sum + paid - reversed;
      }, 0n);
      const paid = bankPaid + (movementsByResult.get(resultId) ?? [])
        .reduce((sum, row) => sum + signedCents(String(row.amount)), 0n);
      const missingEvidence = resultPayments.some(row => isSettled(row) && !row.get('settledAt')) ||
        resultOrders.some(row => isSettled(row) &&
          !(paymentsByOrder.get(String(row.get('id'))) ?? []).some(payment => payment.get('settledAt'))) ||
        resultInstructions.some(row => isSettled(row) &&
          !(ordersByInstruction.get(String(row.get('id'))) ?? []).some(order => isSettled(order)));
      if (requireCompleteEvidence && missingEvidence)
        throw new ConflictError('Um pagamento indicado como liquidado não tem evidência de liquidação completa.');
      const pendingBank = missingEvidence || [...resultInstructions, ...resultOrders, ...resultPayments].some(isUnresolved);
      return { resultId, runId: run.id, employeeId: String(result.get('employeeId')), net: money(net),
        paid: money(paid), bankPaid: money(bankPaid), balance: money(net - paid), excess: paid > net,
        pendingBank, active: active(run), legacyLoanMovements };
    });
    return { balances, movements };
  }
}
