import { randomUUID } from 'node:crypto';
import express from 'express';
import request from 'supertest';
import { createRecordedPaymentRoutes } from '../../modules/payments/presentation/routes/recorded-payments.routes';
import { EmployeeModel } from '../../modules/employees/infrastructure/persistence/models/employee.model';
import { EmployeeProfileSectionModel } from '../../modules/employees/infrastructure/persistence/models/employee-administration.model';
import { AO_2026_ENGINE } from '../../modules/payroll-engine/domain/rules/ao-2026';
import { hash } from '../../modules/payroll/domain/payroll-result';
import { PayrollClosing } from '../../modules/payroll/infrastructure/persistence/models/payroll-workflow.models';
import { SequelizePayrollDocuments } from '../../modules/payroll/infrastructure/adapters/sequelize-payroll-documents';
import { loadEmploymentDeclaration } from '../../modules/payroll/infrastructure/adapters/sequelize-employment-declaration';
import { payrollPdf } from '../../modules/payroll/infrastructure/payroll-export';
import { SequelizePayrollClosingControls } from '../../modules/payroll/infrastructure/adapters/payroll-closing-controls.adapter';
import { withRecordTransaction } from '../../shared/infrastructure/persistence/sequelize-record-store';
import { sequelize } from '../../infra/database';
import { PayrollEmployeeResultModel, PayrollInputSnapshotModel, PayrollPeriodModel, PayrollRunModel } from '../../modules/payroll/infrastructure/persistence/models/payroll.models';
import { RecordedPayrollPayments } from '../../modules/payments/infrastructure/persistence/repositories/recorded-payroll-payments';
import { RecordedPaymentCommand, RecordedPaymentMovement } from '../../modules/payments/infrastructure/persistence/models/recorded-payment.models';
import { PayrollPaymentInstructionModel, PayrollPaymentOrderModel, PayrollPaymentOutboxModel,
  PayrollPaymentReturnModel, PayrollPaymentTransactionModel } from '../../modules/payments/infrastructure/persistence/models/payment.models';
import { PayslipModel } from '../../modules/payslips/infrastructure/persistence/models/payslips.models';
import { CompanyMemberModel } from '../../modules/tenancy/infrastructure/persistence/models/company-member.model';
import { CompanyModel } from '../../modules/tenancy/infrastructure/persistence/models/company.model';
import { RoleModel } from '../../modules/user/infrastructure/persistence/models/role.model';
import { UserModel } from '../../modules/user/infrastructure/persistence/models/user.model';
import { resetTestDatabase } from '../support/database';
import { EmployeeLoanModel } from '../../modules/loans/infrastructure/persistence/models/employee-loan.model';
import { LoanRepaymentModel } from '../../modules/loans/infrastructure/persistence/models/loan-repayment.model';
import { LoanLedgerEntryModel } from '../../modules/loans/infrastructure/persistence/models/loan-ledger-entry.model';
import { SequelizeLoansRepository } from '../../modules/loans/infrastructure/persistence/repositories/sequelize-loans.repository';

jest.setTimeout(60000);

describe('Recorded payroll payments', () => {
  const payments = new RecordedPayrollPayments(() => new Date('2026-11-30T12:00:00Z'));
  const terms = { paymentDate: '2026-11-20', method: 'CHEQUE' as const, reference: 'Banco 001' };
  let companyId: number, admin: number, otherUser: number, periodId: string, runId: string;
  const worker = randomUUID(), first = randomUUID(), second = randomUUID();

  beforeAll(async () => {
    if (sequelize.getDialect() !== 'sqlite' || process.env.NODE_ENV !== 'test') throw new Error('Isolated SQLite required.');
    await resetTestDatabase();
    for (const model of [PayslipModel, PayrollPaymentInstructionModel, PayrollPaymentOrderModel,
      PayrollPaymentTransactionModel, PayrollPaymentReturnModel, PayrollPaymentOutboxModel]) await model.sync();
    companyId = (await CompanyModel.create({ name: 'Payroll payments', slug: 'recorded-payments',
      status: 'ACTIVE', timezone: 'Africa/Luanda', locale: 'pt-AO' })).id;
    const makeActor = async (name: string) => {
      const role = await RoleModel.findOne({ where: { name, companyId: null } });
      const user = await UserModel.create({ name, email: `${name}@payments.test`, status: 'ACTIVE', type: 'PLAYER' });
      await CompanyMemberModel.create({ companyId, userId: user.id, roleId: role!.id, status: 'ACTIVE' });
      return user.id;
    };
    admin = await makeActor('ADMIN');
    otherUser = await makeActor('TEAM_OWNER');
    periodId = randomUUID();
    runId = randomUUID();
    const otherWorker = randomUUID();
    await PayrollPeriodModel.create({ id: periodId, companyId, startDate: '2026-11-01', endDate: '2026-11-30',
      paymentDate: '2026-11-30', status: 'OPEN', version: 1, createdBy: admin });
    await PayrollRunModel.create({ id: runId, companyId, periodId, runType: 'REGULAR', executionScope: 'COLLECTIVE',
      employeeIds: [worker, otherWorker], status: 'CLOSED', version: 1, createdBy: admin, idempotencyKey: runId,
      requestHash: 'fixture', year: 2026, month: 11, sequence: 1 });
    for (const [id, employeeId] of [[first, worker], [second, otherWorker]]) {
      await PayrollEmployeeResultModel.create({ id, companyId, runId, employeeId, currency: 'AOA',
        grossAmount: '100.00', netAmount: '100.00', deductionsAmount: '0.00', employerCostsAmount: '0.00', calculationSnapshot: {} });
    }
  });

  test('isolates the recorded payments API and disables caching of payroll balances', async () => {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.user = { userId: otherUser } as typeof req.user;
      req.tenant = { companyId } as typeof req.tenant;
      next();
    });
    app.use(createRecordedPaymentRoutes(payments, permission => (req, res, next) => {
      if (req.header('X-Permission') !== permission) { res.sendStatus(403); return; }
      next();
    }));
    expect((await request(app).get('/results/' + first)).status).toBe(403);
    const response = await request(app).get('/results/' + first).set('X-Permission', 'payments:recorded:read');
    expect(response.status).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.body.data).toMatchObject({ resultId: first, paid: '0.00', balance: '100.00' });
    expect((await request(app).post('/results/' + first).set('X-Permission', 'payments:recorded:read')
      .send({ ...terms, amount: '10.00', idempotencyKey: 'read-only' })).status).toBe(403);
  });

  test('records only valid authorised requests and reverses each original once', async () => {
    const input = { ...terms, amount: '30.0', idempotencyKey: ' individual ' };
    await expect(payments.record(companyId, otherUser, first, input)).rejects.toThrow(/administrador/);
    for (const date of ['2026-10-31', '2026-11-31', '2026-12-01'])
      await expect(payments.record(companyId, admin, first, { ...input, paymentDate: date })).rejects.toThrow(/data/);
    await expect(payments.record(companyId, admin, first, { ...input, amount: '100.01' })).rejects.toThrow(/saldo/);
    const result = await payments.record(companyId, admin, first, input);
    expect(result).toMatchObject({ paid: '30.00', balance: '70.00', movement: { amount: '30.00', method: 'CHEQUE' } });
    expect(await payments.record(companyId, admin, first, { ...input, amount: '30.00' })).toEqual(result);
    await expect(payments.record(companyId, admin, first, { ...input, amount: '31.00' })).rejects.toThrow(/idempotência/);
    const closing = new SequelizePayrollClosingControls();
    const reconcile = () => sequelize.transaction(transaction => withRecordTransaction(transaction, companyId,
      context => closing.reconcilePayments(companyId, [first], context)));
    await expect(reconcile()).rejects.toThrow(/líquido zero/);
    const reversal = { reason: 'Registo devolvido', idempotencyKey: 'reverse' };
    const reversed = await payments.reverse(companyId, admin, result.movement.id, reversal);
    expect(reversed).toMatchObject({ paid: '0.00', balance: '100.00', movement: { amount: '-30.00', originalId: result.movement.id } });
    expect(await payments.reverse(companyId, admin, result.movement.id, reversal)).toEqual(reversed);
    expect(await reconcile()).toMatchObject({
      gross: '30.00', reversed: '30.00', net: '0.00',
      recordedMovementIds: expect.arrayContaining([result.movement.id, reversed.movement.id]),
    });
    await expect(payments.reverse(companyId, admin, result.movement.id, { ...reversal, idempotencyKey: 'new' })).rejects.toThrow(/estornado/);
    await expect(payments.reverse(companyId, admin, reversed.movement.id, { ...reversal, idempotencyKey: 'new' })).rejects.toThrow(/positivo/);
  });

  test('confirms only the current balances in a closed period and uses the definitive payslip net', async () => {
    await PayslipModel.create({ id: randomUUID(), companyId, runId, employeeId: worker, status: 'PUBLISHED', key: 'receipt',
      data: { payrollResultId: first, snapshot: { payrollResultId: first, currency: 'AOA', netAmount: '80.00' } } });
    const expected = (await payments.periodBalances(companyId, periodId)).balances.map(({ resultId, balance }) => ({ resultId, balance }));
    expect(expected).toContainEqual({ resultId: first, balance: '80.00' });
    const input = { paymentDate: terms.paymentDate, reference: terms.reference, expectedBalances: expected, idempotencyKey: 'period' };
    await payments.record(companyId, admin, second, { ...terms, amount: '20', idempotencyKey: 'partial' });
    await expect(payments.confirmPeriod(companyId, admin, periodId, input)).rejects.toThrow(/mudaram/);
    expect((await payments.resultBalance(companyId, first)).paid).toBe('0.00');
    const updated = (await payments.periodBalances(companyId, periodId)).balances.map(({ resultId, balance }) => ({ resultId, balance }));
    const pending = randomUUID();
    await PayrollRunModel.create({ id: pending, companyId, periodId, runType: 'SUPPLEMENTARY', executionScope: 'INDIVIDUAL',
      employeeIds: [worker], status: 'DRAFT', version: 1, createdBy: admin, idempotencyKey: pending,
      requestHash: 'fixture', year: 2026, month: 11, sequence: 2 });
    await expect(payments.confirmPeriod(companyId, admin, periodId, { ...input, expectedBalances: updated })).rejects.toThrow(/fechados/);
    await PayrollRunModel.update({ status: 'CANCELLED' }, { where: { id: pending } });
    const completed = await payments.confirmPeriod(companyId, admin, periodId, { ...input, expectedBalances: updated });
    expect(completed.movements.map(item => item.amount)).toEqual(['80.00', '80.00']);
    expect(completed.movements.every(item => item.method === 'UNSPECIFIED')).toBe(true);
    expect(await payments.confirmPeriod(companyId, admin, periodId, { ...input, expectedBalances: [...updated].reverse() })).toEqual(completed);
    const zero = completed.balances.map(({ resultId, balance }) => ({ resultId, balance }));
    expect((await payments.confirmPeriod(companyId, admin, periodId, { ...input, expectedBalances: zero, idempotencyKey: 'zero' })).movements).toEqual([]);
    expect(await RecordedPaymentMovement.count()).toBe(5);
    expect(await RecordedPaymentCommand.count()).toBe(5);
  });

  test('rejects a period with an unmatched worker even when the result count is complete', async () => {
    const run = (await PayrollRunModel.findByPk(runId))!;
    const original = run.employeeIds;
    const expectedBalances = (await payments.periodBalances(companyId, periodId)).balances
      .map(({ resultId, balance }) => ({ resultId, balance }));
    const commands = await RecordedPaymentCommand.count();
    await run.update({ employeeIds: [worker, randomUUID()] });
    try {
      await expect(payments.confirmPeriod(companyId, admin, periodId, {
        ...terms, expectedBalances, idempotencyKey: 'wrong-worker',
      })).rejects.toThrow(/incompleta/);
      expect(await RecordedPaymentCommand.count()).toBe(commands);
    } finally {
      await run.update({ employeeIds: original });
    }
  });

  test('signals historical overpayment and counts bank reversals against settlements', async () => {
    const result = await PayrollEmployeeResultModel.findByPk(second);
    const id = randomUUID();
    await PayrollPaymentInstructionModel.create({ id, companyId, payrollResultId: second, employeeId: result!.get('employeeId'),
      amount: '10.00', currency: 'AOA', paymentType: 'REGULAR_SALARY', method: 'BANK_TRANSFER', status: 'PARTIALLY_SETTLED',
      idempotencyKey: 'legacy-instruction', createdBy: admin });
    const orderId = randomUUID();
    await PayrollPaymentOrderModel.create({ id: orderId, companyId, instructionId: id, providerId: 'fixture',
      amount: '10.00', currency: 'AOA', status: 'PARTIALLY_SETTLED', idempotencyKey: 'legacy-order', createdBy: admin });
    const transactionId = randomUUID();
    await PayrollPaymentTransactionModel.create({ id: transactionId, companyId, orderId, amount: '10.00',
      currency: 'AOA', status: 'PARTIALLY_SETTLED', settledAt: new Date('2026-11-24'), providerReference: 'legacy-settlement' });
    await PayrollPaymentReturnModel.create({ id: randomUUID(), companyId, transactionId, amount: '2.00',
      currency: 'AOA', reason: 'Devolução', returnedAt: new Date('2026-11-25') });
    expect(await payments.resultBalance(companyId, second)).toMatchObject({
      bankPaid: '8.00', paid: '108.00', balance: '-8.00', excess: true,
    });
    await expect(payments.record(companyId, admin, second, { ...terms, amount: '1.00', idempotencyKey: 'excess' }))
      .rejects.toThrow(/excesso/);
  });

  test('reads a closed receipt and worksheet without recalculation and rejects a period mismatch', async () => {
    const employeeId = randomUUID(), id = randomUUID(), resultId = randomUUID(), sourceId = randomUUID();
    const period = { startDate: '2026-04-01', endDate: '2026-04-30' };
    const paymentPeriod = await PayrollPeriodModel.create({ ...period, id: randomUUID(), companyId,
      paymentDate: period.endDate, status: 'CLOSED', version: 1, createdBy: admin });
    await CompanyModel.update({ nif: '123456789' }, { where: { id: companyId } });
    await EmployeeProfileSectionModel.sync();
    await EmployeeModel.create({ id: employeeId, companyId, employeeNumber: 'REC-01', firstName: 'Ana', lastName: 'Teste', status: 'ACTIVE', jobTitle: 'Técnica', admissionDate: new Date('2026-01-01') });
    await EmployeeProfileSectionModel.create({ companyId, employeeId, section: 'tax', version: 1,
      content: { nif: '001234567AB', socialSecurityNumber: '00001' } });
    await PayrollRunModel.create({ id, companyId, periodId: paymentPeriod.id, runType: 'SUPPLEMENTARY',
      executionScope: 'INDIVIDUAL', employeeIds: [employeeId], status: 'CLOSED', version: 8, preparationVersion: 2,
      createdBy: admin, idempotencyKey: id, requestHash: 'fixture', year: 2026, month: 4, sequence: 2 });
    const source = { companyId, employeeId, payrollRunId: id, period, legalRuleSetVersion: '2026-test', data: {} };
    const inputHash = hash(source);
    await PayrollInputSnapshotModel.create({ id: sourceId, companyId, employeeId, runId: id, preparationVersion: 2,
      inputHash, snapshotData: { ...source, inputSnapshotId: sourceId, inputHash } });
    const totals = { grossAmount: '100.00', deductionsAmount: '-2.00', netAmount: '102.00', employerCostsAmount: '8.00' };
    const calculationSnapshot = { ...totals, currency: 'AOA', employeeId, engineVersion: AO_2026_ENGINE,
      legalRuleSetVersion: source.legalRuleSetVersion, calculationTraceId: 'closed-worksheet', simulation: false,
      inputSnapshotId: sourceId, inputHash, monthly: { opening: { runIds: ['original-run'] } }, lines: [
        { type: 'EARNING', code: 'CHRISTMAS', amount: '100.00', sourceReference: 'annual-complement' },
        { type: 'DEDUCTION', code: 'IRT', amount: '-2.00', sourceReference: 'irt-adjustment' },
        { type: 'EMPLOYER_COST', code: 'INSS_EMPLOYER', amount: '8.00', sourceReference: 'employer-inss' },
      ] };
    const result = { id: resultId, companyId, runId: id, employeeId, currency: 'AOA', ...totals, calculationSnapshot };
    await PayrollEmployeeResultModel.create(result);
    await PayrollClosing.create({ id: randomUUID(), companyId, runId: id, status: 'CLOSED', version: 1,
      key: id, data: { results: [result] } });
    await payments.record(companyId, admin, resultId, { ...terms, paymentDate: period.endDate,
      amount: '12.00', idempotencyKey: 'closed-worksheet-payment' });
    const documents = new SequelizePayrollDocuments();
    const read = <T>(action: (context: Parameters<SequelizePayrollDocuments['sheet']>[2]) => Promise<T>) =>
      sequelize.transaction(transaction => withRecordTransaction(transaction, companyId, action));
    const receipt = () => read(context => documents.receipt(companyId, id, resultId, employeeId, context));
    expect(await receipt()).toMatchObject({ deductions: '-2.00', net: '102.00', paid: '12.00', balance: '90.00',
      calculation: { employerCostsAmount: '8.00', lines: expect.arrayContaining([expect.objectContaining({ code: 'IRT', amount: '-2.00' })]) } });
    const sheet = await read(context => documents.sheet(companyId, id, context));
    expect(sheet[1]).toEqual(expect.arrayContaining(['Remuneração Natal (CHRISTMAS)', 'Pago', 'Saldo']));
    expect(sheet.at(-1)?.slice(-5)).toEqual(['100.00', '-2.00', '102.00', '12.00', '90.00']);
    const pdf = payrollPdf(sheet, { fitToOnePage: true }).toString('latin1');
    expect(pdf).toMatch(/\/Count 1\b/);
    expect(pdf).toContain('Ana Teste');
    const declarationTerms = { employeeId, referenceMonth: '2026-04', issueDate: '2026-05-01',
      location: 'Luanda', purpose: 'Abertura de conta', signatoryName: 'Ana RH', signatoryRole: 'Directora' };
    await expect(loadEmploymentDeclaration(companyId, declarationTerms)).resolves.toMatchObject({ net: '102.00', job: 'Técnica' });
    await paymentPeriod.update({ endDate: '2026-04-29' });
    await expect(receipt()).rejects.toThrow(/prova da memória salarial/);
    await expect(loadEmploymentDeclaration(companyId, declarationTerms)).rejects.toThrow(/prova da memória salarial/);
  });

  test('attributes only confirmed legacy ad hoc discounts to the first closing', async () => {
    const legacyPeriod = randomUUID();
    await PayrollPeriodModel.create({ id: legacyPeriod, companyId, startDate: '2026-09-01', endDate: '2026-09-30',
      paymentDate: '2026-09-30', status: 'CLOSED', version: 1, createdBy: admin });
    const rows: Array<{ runId: string; resultId: string }> = [];
    for (const sequence of [1, 2, 3]) {
      const id = randomUUID();
      await PayrollRunModel.create({ id, companyId, periodId: legacyPeriod, runType: 'REGULAR', executionScope: 'INDIVIDUAL',
        employeeIds: [worker], status: 'CLOSED', version: 1, createdBy: admin, idempotencyKey: id,
        requestHash: 'legacy', year: 2026, month: 9, sequence });
      const resultId = randomUUID();
      await PayrollEmployeeResultModel.create({ id: resultId, companyId, runId: id, employeeId: worker, currency: 'AOA',
        grossAmount: '100.00', netAmount: '100.00', deductionsAmount: '0.00', employerCostsAmount: '0.00',
        calculationSnapshot: { engineVersion: sequence === 1 ? 'ao-2026-trunc-rubrics-v7' : '1.0.1', lines: [] } });
      rows.push({ runId: id, resultId });
    }
    const loanId = randomUUID();
    await EmployeeLoanModel.create({
      id: loanId, companyId, employeeId: worker, applicationId: randomUUID(), loanNumber: 'LEGACY-REC',
      principalAmount: '1000.00', currency: 'AOA', status: 'ACTIVE', version: 1,
    });
    const confirmed = randomUUID();
    for (const movement of [
      { id: confirmed, status: 'CONFIRMED', payrollMonth: '2026-09', installmentId: null },
      { id: randomUUID(), status: 'REVERSED', payrollMonth: '2026-09', installmentId: null },
      { id: randomUUID(), status: 'CONFIRMED', payrollMonth: '2026-10', installmentId: null },
      { id: randomUUID(), status: 'CONFIRMED', payrollMonth: '2026-09', installmentId: randomUUID() },
    ] as const) {
      await LoanRepaymentModel.create({ companyId, loanId, amount: '10.00', currency: 'AOA', source: 'PAYROLL',
        createdAt: new Date(), idempotencyKey: movement.id, ...movement });
    }
    expect(await payments.resultBalance(companyId, rows[1].resultId)).toMatchObject({
      net: '90.00', legacyLoanMovements: [{ id: confirmed, amount: '10.00' }],
    });
    for (const index of [0, 2])
      expect(await payments.resultBalance(companyId, rows[index].resultId)).toMatchObject({ net: '100.00', legacyLoanMovements: [] });

    await LoanRepaymentModel.update({ payrollRunId: rows[1].runId }, { where: { companyId, id: confirmed } });
    const ledger = { companyId, loanId, installmentId: null, interestAmount: '0.00', currency: 'AOA',
      occurredAt: new Date(), createdBy: admin };
    await LoanLedgerEntryModel.bulkCreate([
      { ...ledger, id: randomUUID(), entryType: 'DISBURSEMENT', principalAmount: '1000.00',
        source: 'DISBURSEMENT', idempotencyKey: 'document-disbursement' },
      { ...ledger, id: randomUUID(), entryType: 'REPAYMENT', principalAmount: '10.00',
        source: 'REPAYMENT', externalReference: confirmed, idempotencyKey: 'document-repayment' },
    ]);
    const loans = new SequelizeLoansRepository();
    const reversed = await sequelize.transaction(transaction =>
      loans.reversePayrollClosing(companyId, rows[1].runId, admin, 'Reconciliação do fecho', [], transaction));
    expect(reversed).toEqual([confirmed]);
    expect((await LoanRepaymentModel.findByPk(confirmed))?.status).toBe('REVERSED');
    expect(await payments.resultBalance(companyId, rows[1].resultId)).toMatchObject({ net: '100.00', legacyLoanMovements: [] });
  });
});
