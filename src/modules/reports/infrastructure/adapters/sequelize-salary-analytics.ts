import { Op, Transaction } from 'sequelize';
import { ConflictError } from '../../../../shared/errors/app.error';
import { legacyPayrollEngines } from '../../../loans/infrastructure/persistence/repositories/legacy-payroll-adjustments';
import { RecordedPayrollPayments } from '../../../payments/infrastructure/persistence/repositories/recorded-payroll-payments';
import { AO_2026_ENGINE } from '../../../payroll-engine/domain/rules/ao-2026';
import type { PayrollInputSnapshot } from '../../../payroll/application/ports/payroll-calculator.port';
import { cents, hash, signedCents, validateCalculation } from '../../../payroll/domain/payroll-result';
import { verifyClosedPayrollResult } from '../../../payroll/infrastructure/adapters/sequelize-payroll-documents';
import { PayrollEmployeeResultModel, PayrollInputSnapshotModel, PayrollPeriodModel, PayrollRunModel } from '../../../payroll/infrastructure/persistence/models/payroll.models';
import { PayrollClosing } from '../../../payroll/infrastructure/persistence/models/payroll-workflow.models';
import { EmployeeProfessionalHistoryModel } from '../../../employees/infrastructure/persistence/models/employee-professional-history.model';
import { calculatedStates, countsByStatus, inactiveStates, payrollTotals, type PayrollSelection, type SalaryReportRow,
  type WorkspacePayroll } from '../../domain/workspace-analytics';

type Range = { from?: string; to?: string };
type PeriodRun = { run: PayrollRunModel; period: PayrollPeriodModel; month: string };
type Result = ReturnType<typeof validateCalculation>;
const totalsFields = ['grossAmount', 'deductionsAmount', 'netAmount', 'employerCostsAmount'] as const;
const storedAmount = (value: unknown) => {
  if (value === undefined || value === null || value === '') throw new ConflictError('Falta um total na memória salarial.');
  return signedCents(String(value));
};
const record = (value: unknown) => value && typeof value === 'object' && !Array.isArray(value)
  ? value as Record<string, unknown> : undefined;

export class SequelizeSalaryAnalytics {
  private readonly payments = new RecordedPayrollPayments();

  async workspace(companyId: number, range: Range, employeeIds: Set<string> | undefined, transaction: Transaction): Promise<WorkspacePayroll> {
    const runs = (await this.runs(companyId, range, transaction)).filter(({ run }) =>
      !employeeIds || run.employeeIds.some(employee => employeeIds.has(employee)));
    const month = runs.reduce<string | null>((latest, item) => latest === null || item.month > latest ? item.month : latest, null);
    const selected = runs.filter(row => row.month === month);
    const closed = selected.filter(({ run }) => run.status === 'CLOSED');
    const pending = selected.filter(({ run }) => run.status !== 'CLOSED');
    const entries = (await this.read(companyId, closed, transaction)).filter(row => !employeeIds || employeeIds.has(row.employeeId));
    return { month, closedRuns: closed.length, pendingRuns: pending.length,
      pendingByStatus: countsByStatus(pending.map(item => item.run)), closed: closed.length ? payrollTotals(entries) : null };
  }

  async detail(companyId: number, range: Range, selection: PayrollSelection, transaction: Transaction, includePayments: boolean) {
    const runs = await this.runs(companyId, range, transaction);
    return this.read(companyId, runs.filter(({ run }) =>
      selection === 'CLOSED' ? run.status === 'CLOSED' : calculatedStates.includes(run.status)), transaction, true, includePayments);
  }

  private async runs(companyId: number, range: Range, transaction: Transaction): Promise<PeriodRun[]> {
    const periods = await PayrollPeriodModel.findAll({
      where: { companyId, ...(range.from || range.to ? { startDate: {
        ...(range.from && { [Op.gte]: range.from }), ...(range.to && { [Op.lte]: range.to }),
      } } : {}) }, transaction,
    });
    if (!periods.length) return [];
    const byId = new Map(periods.map(period => [period.id, period]));
    const runs = await PayrollRunModel.findAll({
      where: { companyId, periodId: [...byId.keys()], status: { [Op.notIn]: inactiveStates },
        runType: { [Op.ne]: 'SIMULATION' } }, order: [['year', 'ASC'], ['month', 'ASC'], ['sequence', 'ASC'], ['id', 'ASC']], transaction,
    });
    return runs.map(run => {
      const period = byId.get(run.periodId)!;
      const month = period.startDate.slice(0, 7);
      if ((run.year != null && Number(month.slice(0, 4)) !== run.year) ||
          (run.month != null && Number(month.slice(5, 7)) !== run.month) || !Array.isArray(run.employeeIds))
        throw new ConflictError('A competência ou a lista de trabalhadores do processamento não reconcilia.');
      return { run, period, month };
    });
  }

  private async read(companyId: number, selected: PeriodRun[], transaction: Transaction, historicalCenters = false, includePayments = true) {
    if (!selected.length) return [];
    const runId = selected.map(item => item.run.id);
    const closedIds = selected.flatMap(item => item.run.status === 'CLOSED' ? [item.run.id] : []);
    const [results, inputs, closings] = await Promise.all([
      PayrollEmployeeResultModel.findAll({ where: { companyId, runId }, order: [['employeeId', 'ASC']], transaction }),
      PayrollInputSnapshotModel.findAll({ where: { companyId, runId }, transaction }),
      closedIds.length ? PayrollClosing.findAll({ where: { companyId, runId: closedIds, status: 'CLOSED' }, transaction }) : [],
    ]);
    const resultsByRun = new Map<string, PayrollEmployeeResultModel[]>();
    for (const result of results) {
      const id = String(result.get('runId'));
      const rows = resultsByRun.get(id) ?? [];
      rows.push(result);
      resultsByRun.set(id, rows);
    }
    const evidenceById = new Map(inputs.map(input => [input.get('id'), input]));
    const rows: Array<{ entry: SalaryReportRow; historyId?: number; run: PayrollRunModel; result: PayrollEmployeeResultModel }> = [];
    try {
      for (const { run, period, month } of selected) {
        const runResults = resultsByRun.get(run.id) ?? [];
        const resultEmployees = new Set(runResults.map(result => result.get('employeeId')));
        if (!run.employeeIds.length || resultEmployees.size !== run.employeeIds.length ||
            runResults.length !== run.employeeIds.length || !run.employeeIds.every(employee => resultEmployees.has(employee)))
          throw new ConflictError('O processamento tem linhas salariais em falta ou repetidas.');
        const closing = closings.filter(row => row.runId === run.id);
        const frozen = closing[0]?.data.results;
        if (run.status === 'CLOSED' && (closing.length !== 1 || !Array.isArray(frozen) || frozen.length !== runResults.length))
          throw new ConflictError('A memória do fecho está indisponível ou incompleta.');
        const originalById = new Map((Array.isArray(frozen) ? frozen : []).map(row => [row.id, row]));
        const entries = runResults.map(result => {
          const employeeId = String(result.get('employeeId'));
          const calculation = run.status === 'CLOSED'
            ? verifyClosedPayrollResult(companyId, run, result, originalById.get(result.get('id')), evidenceById)
            : validateCalculation(result.get('calculationSnapshot'));
          const input = this.input(companyId, run, period, employeeId, calculation, evidenceById);
          if (calculation.employeeId !== employeeId || calculation.simulation || calculation.currency !== 'AOA' ||
              result.get('currency') !== 'AOA' || totalsFields.some(field => storedAmount(result.get(field)) !== storedAmount(calculation[field])))
            throw new ConflictError('As rubricas e os totais do processamento não reconciliam.');
          const history = record(input?.data.professionalHistory);
          const reference = Number(record(input?.data.salaryHistory)?.professionalHistoryId ?? history?.id);
          const person = record(input?.data.employee);
          if ((history?.companyId !== undefined && Number(history.companyId) !== companyId) ||
              (history?.employeeId !== undefined && history.employeeId !== employeeId))
            throw new ConflictError('A memória profissional não corresponde ao trabalhador do processamento.');
          const entry: SalaryReportRow = {
            resultId: String(result.get('id')), runId: run.id, employeeId, month, status: run.status,
            currency: calculation.currency, grossAmount: calculation.grossAmount, deductionsAmount: calculation.deductionsAmount,
            netAmount: calculation.netAmount, employerCostsAmount: calculation.employerCostsAmount,
            lines: calculation.lines, costCenterId: null,
            employeeName: [person?.firstName, person?.lastName].filter(value => typeof value === 'string').join(' ') || undefined,
          };
          let historyId: number | undefined;
          if (historicalCenters && Number.isSafeInteger(reference) && reference > 0) {
            if (Number(history?.id) === reference && history && Object.prototype.hasOwnProperty.call(history, 'costCenterId')) {
              if (typeof history.costCenterId === 'string' && history.costCenterId) entry.costCenterId = history.costCenterId;
            } else historyId = reference;
          }
          return { entry, run, result, historyId };
        });
        if (run.status === 'CLOSED') {
          const totals = record(closing[0].data.totals);
          if (totalsFields.some(field => storedAmount(totals?.[field]) !==
              entries.reduce((total, { entry }) => total + storedAmount(entry[field]), 0n)))
            throw new ConflictError('Os totais guardados do fecho não reconciliam com as entradas.');
        }
        rows.push(...entries);
      }
      const payable = includePayments ? rows.filter(({ run }) => run.status === 'CLOSED') : [];
      if (payable.length) {
        const balances = await this.payments.exportBalances(companyId, payable, transaction, { requireCompleteEvidence: true });
        const byId = new Map(balances.map(balance => [balance.resultId, balance]));
        if (balances.length !== payable.length || byId.size !== payable.length)
          throw new ConflictError('As posições de pagamento dos fechos estão incompletas.');
        for (const { entry } of payable) {
          const balance = byId.get(entry.resultId);
          if (!balance || !balance.active || balance.runId !== entry.runId || balance.employeeId !== entry.employeeId ||
              signedCents(balance.paid) < 0n ||
              cents(balance.net) - signedCents(balance.paid) !== signedCents(balance.balance))
            throw new ConflictError('A posição de pagamento de uma entrada fechada não reconcilia.');
          entry.payment = { payable: balance.net, paid: balance.paid, balance: balance.balance, excess: balance.excess };
        }
      }
    } catch (error) {
      if (error instanceof ConflictError) throw error;
      if (error instanceof Error && ['ZodError', 'AppError'].includes(error.name))
        throw new ConflictError('O conjunto de totais, rubricas ou pagamentos está incompleto ou inválido.');
      throw error;
    }
    const historyIds = [...new Set(rows.flatMap(row => row.historyId ? [row.historyId] : []))];
    if (historyIds.length) {
      const histories = await EmployeeProfessionalHistoryModel.findAll({ where: { companyId, id: historyIds },
        attributes: ['id', 'employeeId', 'costCenterId'], transaction });
      const byId = new Map(histories.map(row => [row.id, row]));
      for (const { entry, historyId } of rows) {
        const history = historyId ? byId.get(historyId) : undefined;
        if (history?.employeeId === entry.employeeId) entry.costCenterId = history.costCenterId;
      }
    }
    return rows.map(row => row.entry);
  }

  private input(companyId: number, run: PayrollRunModel, period: PayrollPeriodModel, employeeId: string,
    result: Result, evidenceById: ReadonlyMap<unknown, PayrollInputSnapshotModel>) {
    const input = evidenceById.get(result.inputSnapshotId);
    const evidence = input?.get('snapshotData') as PayrollInputSnapshot | undefined;
    if (result.engineVersion !== AO_2026_ENGINE) {
      if (!legacyPayrollEngines.has(result.engineVersion)) throw new ConflictError('A versão da memória salarial não é reconhecida.');
      if (!input || !evidence) return undefined;
    }
    if (!input || !evidence || input.get('runId') !== run.id || input.get('employeeId') !== employeeId ||
        Number(input.get('preparationVersion')) !== run.preparationVersion ||
        input.get('inputHash') !== result.inputHash || evidence.period?.startDate !== period.startDate ||
        evidence.period.endDate !== period.endDate || evidence.legalRuleSetVersion !== result.legalRuleSetVersion)
      throw new ConflictError('A preparação do processamento não corresponde à memória salarial.');
    const { inputSnapshotId, inputHash, ...source } = evidence;
    if (inputSnapshotId !== result.inputSnapshotId || inputHash !== result.inputHash || hash(source) !== inputHash ||
        source.companyId !== companyId || source.employeeId !== employeeId || source.payrollRunId !== run.id)
      throw new ConflictError('A memória de origem não reconcilia com o processamento.');
    return evidence;
  }
}
