import { Transaction } from 'sequelize';
import { ConflictError, NotFoundError } from '../../../../shared/errors/app.error';
import { RecordStoreContext } from '../../../../shared/application/ports/record-store.port';
import { resolveRecordTransaction } from '../../../../shared/infrastructure/persistence/sequelize-record-store';
import { EmployeeProfileSectionModel } from '../../../employees/infrastructure/persistence/models/employee-administration.model';
import { EmployeeModel } from '../../../employees/infrastructure/persistence/models/employee.model';
import { legacyPayrollEngines } from '../../../loans/infrastructure/persistence/repositories/legacy-payroll-adjustments';
import { RecordedPayrollPayments } from '../../../payments/infrastructure/persistence/repositories/recorded-payroll-payments';
import { AO_2026_ENGINE } from '../../../payroll-engine/domain/rules/ao-2026';
import { isChristmas } from '../../../salary-structure/domain/recurring-allowance';
import { CompanyModel } from '../../../tenancy/infrastructure/persistence/models/company.model';
import { PayrollDocument } from '../../domain/payroll-document';
import { cents, hash, money, signedCents, validateCalculation } from '../../domain/payroll-result';
import type { PayrollInputSnapshot } from '../../application/ports/payroll-calculator.port';
import { PayrollEmployeeResultModel, PayrollInputSnapshotModel, PayrollPeriodModel, PayrollRunModel } from '../persistence/models/payroll.models';
import { PayrollClosing } from '../persistence/models/payroll-workflow.models';

function identity(value: unknown) {
  return typeof value === 'string' ? value.trim() : '';
}

function readCalculation(snapshot: unknown) {
  try {
    return validateCalculation(snapshot);
  } catch {
    throw new ConflictError('As rubricas e os totais da memória salarial não reconciliam.');
  }
}

export function verifyClosedPayrollResult(companyId: number, run: PayrollRunModel, result: PayrollEmployeeResultModel,
  original: Record<string, unknown> | undefined, evidenceById: ReadonlyMap<unknown, PayrollInputSnapshotModel>,
  period?: Pick<PayrollPeriodModel, 'startDate' | 'endDate'>) {
  const runId = run.id;
  const employeeId = String(result.get('employeeId'));
  const snapshot = result.get('calculationSnapshot') as Record<string, unknown>;
  const calculation = readCalculation(snapshot);
  if (calculation.engineVersion !== AO_2026_ENGINE && !legacyPayrollEngines.has(calculation.engineVersion))
    throw new ConflictError('A versão do motor da memória salarial não é reconhecida.');
  if (!original || Number(original.companyId) !== companyId || original.runId !== runId ||
      original.employeeId !== employeeId || !original.calculationSnapshot ||
      hash(original.calculationSnapshot) !== hash(snapshot) || calculation.employeeId !== employeeId ||
      !run.employeeIds.includes(employeeId) || calculation.simulation || calculation.currency !== 'AOA' || result.get('currency') !== 'AOA')
    throw new ConflictError('O resultado não corresponde à memória preservada do fecho.');
  for (const field of ['grossAmount', 'deductionsAmount', 'netAmount', 'employerCostsAmount'] as const) {
    if (signedCents(String(result.get(field))) !== signedCents(calculation[field]) ||
        signedCents(String(original[field])) !== signedCents(calculation[field]))
      throw new ConflictError('As rubricas e os totais do fecho não reconciliam.');
  }
  if (calculation.engineVersion === AO_2026_ENGINE) {
    const input = evidenceById.get(snapshot.inputSnapshotId);
    const evidence = input?.get('snapshotData') as PayrollInputSnapshot | undefined;
    if (!input || !evidence || input.get('employeeId') !== employeeId || input.get('runId') !== runId ||
        Number(input.get('preparationVersion')) !== run.preparationVersion || input.get('inputHash') !== snapshot.inputHash)
      throw new ConflictError('Falta a memória de cálculo associada ao fecho.');
    const { inputHash, inputSnapshotId, ...source } = evidence;
    if (inputHash !== snapshot.inputHash || inputSnapshotId !== snapshot.inputSnapshotId || hash(source) !== inputHash ||
        evidence.companyId !== companyId || evidence.payrollRunId !== runId || evidence.employeeId !== employeeId ||
        evidence.legalRuleSetVersion !== calculation.legalRuleSetVersion ||
        (period && (evidence.period?.startDate !== period.startDate || evidence.period.endDate !== period.endDate)))
      throw new ConflictError('A prova da memória salarial não corresponde ao fecho.');
  }
  return calculation;
}

export class SequelizePayrollDocuments {
  private readonly payments = new RecordedPayrollPayments();

  async receipt(companyId: number, runId: string, resultId: string, employeeId: string, context: RecordStoreContext) {
    const rows = await this.load(companyId, runId, resolveRecordTransaction(context)!, resultId);
    const row = rows[0];
    if (!row || row.employeeId !== employeeId) throw new NotFoundError('Resultado fechado do trabalhador');
    return row;
  }

  async sheet(companyId: number, runId: string, context: RecordStoreContext) {
    const documents = await this.load(companyId, runId, resolveRecordTransaction(context)!);
    const amounts = documents.map(doc => {
      const lines = new Map<string, bigint>();
      for (const line of doc.calculation.lines) {
        const key = `${line.type}:${line.code}`;
        lines.set(key, (lines.get(key) ?? 0n) + signedCents(line.amount));
      }
      if (doc.legacyLoanMovements.length) lines.set('DEDUCTION:LOAN_CONFIRMED_AD_HOC', cents(doc.loanAdjustment));
      return lines;
    });
    const columns = [...new Set(amounts.flatMap(lines => [...lines.keys()]))];
    const headings = { EARNING: 'Remuneração', DEDUCTION: 'Desconto', EMPLOYER_COST: 'Encargo patronal' } as const;
    const headers = ['Trabalhador', 'Código', 'NIF', 'Moeda', ...columns.map(label => {
      const [kind, ...parts] = label.split(':');
      const code = parts.join(':');
      return `${headings[kind as keyof typeof headings]} ${isChristmas(code) ? `Natal (${code})` : code}`;
    }), 'Bruto', 'Total descontos', 'Líquido', 'Pago', 'Saldo'];
    const total = Array<bigint>(columns.length + 5).fill(0n);
    const rows = documents.map((doc, index) => {
      const values = [...columns.map(code => amounts[index].get(code)),
        ...[doc.calculation.grossAmount, doc.deductions, doc.net, doc.paid, doc.balance].map(signedCents)];
      values.forEach((amount, position) => { total[position] += amount ?? 0n; });
      return [doc.employee.fullName, doc.employee.employeeCode, doc.employee.taxId,
        doc.calculation.currency, ...values.map(amount => amount === undefined ? '' : money(amount))];
    });
    const first = documents[0];
    return [[first.employer.name, `NIF ${first.employer.taxId}`, first.period.startDate, first.period.endDate],
      headers, ...rows, ['TOTAL', '', '', 'AOA', ...total.map(money)]];
  }

  private async load(companyId: number, runId: string, transaction: Transaction, resultId?: string): Promise<PayrollDocument[]> {
    const run = await PayrollRunModel.findOne({ where: { companyId, id: runId }, transaction });
    if (!run || run.status !== 'CLOSED' || run.runType === 'SIMULATION')
      throw new ConflictError('O documento definitivo exige um processamento financeiro fechado.');
    const closing = await PayrollClosing.findOne({ where: { companyId, runId, status: 'CLOSED' }, transaction });
    const preserved = closing?.data.results as Array<Record<string, unknown>> | undefined;
    if (!Array.isArray(preserved) || preserved.length !== run.employeeIds.length)
      throw new ConflictError('A memória do fecho está indisponível ou incompleta.');
    const results = await PayrollEmployeeResultModel.findAll({
      where: { companyId, runId, ...(resultId ? { id: resultId } : {}) },
      order: [['employeeId', 'ASC']], transaction,
    });
    if (!results.length || (!resultId && results.length !== run.employeeIds.length))
      throw new ConflictError('Os resultados do fecho estão incompletos.');
    const employeeIds = results.map(row => String(row.get('employeeId')));
    const company = await CompanyModel.findByPk(companyId, { transaction });
    const period = await PayrollPeriodModel.findOne({ where: { companyId, id: run.periodId }, transaction });
    if (!company?.name.trim() || !identity(company?.nif) || !period)
      throw new ConflictError('O documento exige a identificação fiscal da empresa e o período do fecho.');
    const employees = await EmployeeModel.findAll({ where: { companyId, id: employeeIds }, transaction });
    const profiles = await EmployeeProfileSectionModel.findAll({ where: { companyId, employeeId: employeeIds, section: 'tax' }, transaction });
    const inputs = await PayrollInputSnapshotModel.findAll({ where: { companyId, runId, employeeId: employeeIds }, transaction });
    const balances = await this.payments.documentBalances(companyId, run, results, transaction);
    const frozen = new Map(preserved.map(row => [String(row.id), row]));
    const people = new Map(employees.map(row => [row.id, row]));
    const tax = new Map(profiles.map(row => [row.employeeId, row.content as { nif?: string; socialSecurityNumber?: string }]));
    const evidenceById = new Map(inputs.map(row => [row.get('id'), row]));
    return results.map((result, index) => {
      const id = String(result.get('id'));
      const employeeId = String(result.get('employeeId'));
      const original = frozen.get(id);
      const snapshot = result.get('calculationSnapshot');
      const calculation = verifyClosedPayrollResult(companyId, run, result, original, evidenceById, period);
      const employee = people.get(employeeId);
      const fiscal = tax.get(employeeId);
      const fullName = employee && [employee.firstName, employee.lastName].map(identity).filter(Boolean).join(' ');
      if (!employee || !fullName || !identity(employee.employeeNumber) || !identity(fiscal?.nif) || !identity(fiscal?.socialSecurityNumber))
        throw new ConflictError(`Falta identificação do trabalhador ${employeeId}.`);
      const balance = balances[index];
      const adjustment = balance.legacyLoanMovements.reduce((total, move) => total + cents(move.amount), 0n);
      const deductions = signedCents(calculation.deductionsAmount) + adjustment;
      if (cents(calculation.grossAmount) - deductions !== cents(balance.net))
        throw new ConflictError('O líquido do recibo e as rubricas não reconciliam com a memória do fecho.');
      return {
        resultId: id, runId, employeeId, calculation,
        employer: { name: company.name, taxId: identity(company.nif), address: company.profile?.address ?? null },
        employee: { fullName, employeeCode: employee.employeeNumber, taxId: identity(fiscal?.nif),
          socialSecurityNumber: identity(fiscal?.socialSecurityNumber),
          department: employee.departmentId == null ? null : String(employee.departmentId), jobTitle: employee.jobTitle },
        period: { startDate: period.startDate, endDate: period.endDate },
        payrollSnapshotHash: hash({ id, companyId, runId, calculation: snapshot }),
        legacyLoanMovements: balance.legacyLoanMovements, loanAdjustment: money(adjustment),
        deductions: money(deductions), net: balance.net, paid: balance.paid, balance: balance.balance, excess: balance.excess,
      };
    });
  }
}
