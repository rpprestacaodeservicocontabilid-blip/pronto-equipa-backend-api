import { Op, Transaction } from 'sequelize';
import { ConflictError } from '../../../../shared/errors/app.error';
import { AO_2026_ENGINE } from '../../../payroll-engine/domain/rules/ao-2026';
import type { PayrollInputSnapshot } from '../../application/ports/payroll-calculator.port';
import { fiscalText, reconcileMonthlyPayroll, type MonthlyPayrollEntry, type PayrollFiscalIdentity } from '../../domain/monthly-payroll-export';
import { PayrollPeriod } from '../../domain/payroll';
import { hash } from '../../domain/payroll-result';
import { PayrollEmployeeResultModel, PayrollInputSnapshotModel, PayrollPeriodModel, PayrollRunModel } from '../persistence/models/payroll.models';
import { PayrollClosing, PayrollIssue, PayrollItem } from '../persistence/models/payroll-workflow.models';
import { verifyClosedPayrollResult } from './sequelize-payroll-documents';

export interface ClosedEmployeeMonthSource {
  runId: string;
  sequence: number;
  closingId: string;
  resultId: string;
  inputHash: string;
  resultHash: string;
  closingHash: string;
}

export async function readClosedEmployeeMonth(
  companyId: number, employeeId: string, startDate: string, endDate: string, transaction: Transaction,
) {
  const [year, monthNumber] = startDate.split('-').map(Number);
  const periods = await PayrollPeriodModel.findAll({
    where: { companyId, startDate: { [Op.between]: [startDate, endDate] } }, transaction,
  });
  const runs = await PayrollRunModel.findAll({
    where: { companyId, runType: { [Op.ne]: 'SIMULATION' }, status: { [Op.ne]: 'ANNULLED' },
      [Op.or]: [{ year, month: monthNumber }, { periodId: { [Op.in]: periods.map(period => period.id) } }] },
    order: [['sequence', 'ASC'], ['id', 'ASC']], transaction,
  });
  const sources: ClosedEmployeeMonthSource[] = [];
  if (!runs.length) return { sources, prior: undefined };
  const byEmployee = { companyId, employeeId, runId: runs.map(run => run.id) };
  const [results, items] = await Promise.all([
    PayrollEmployeeResultModel.findAll({ where: byEmployee, transaction }),
    PayrollItem.findAll({ where: byEmployee, transaction }),
  ]);
  const belongs = new Set([...results.map(result => result.get('runId')), ...items.map(item => item.runId)]);
  const selected = runs.filter(run => run.employeeIds.includes(employeeId) || belongs.has(run.id));
  if (selected.some(run => run.status !== 'CLOSED'))
    throw new ConflictError('Existe um processamento do trabalhador por fechar nesta competência. Conclua-o ou anule-o.');
  if (!selected.length) return { sources, prior: undefined };

  const runId = selected.map(run => run.id);
  const [inputs, closings, openIssues] = await Promise.all([
    PayrollInputSnapshotModel.findAll({ where: { companyId, employeeId, runId }, transaction }),
    PayrollClosing.findAll({ where: { companyId, runId, status: 'CLOSED' }, transaction }),
    PayrollIssue.count({ where: { companyId, runId, status: 'OPEN',
      [Op.or]: [{ employeeId }, { employeeId: null }] }, transaction }),
  ]);
  if (openIssues) throw new ConflictError('Existem pendências de cálculo nos fechos de origem.');
  const evidenceById = new Map(inputs.map(input => [input.get('id'), input]));
  const entries: MonthlyPayrollEntry<PayrollFiscalIdentity | undefined>[] = [];
  for (const run of selected) {
    const sequence = Number(run.get('sequence'));
    const period = periods.find(item => item.id === run.periodId);
    const closingRows = closings.filter(item => item.runId === run.id);
    const resultRows = results.filter(item => item.get('runId') === run.id);
    const itemRows = items.filter(item => item.runId === run.id);
    const [closing] = closingRows;
    const [result] = resultRows;
    const preserved = closing?.data.results;
    if (run.year !== year || run.month !== monthNumber || !Number.isSafeInteger(sequence) || sequence <= 0 ||
        sequence <= (sources[sources.length - 1]?.sequence ?? 0) || !period ||
        !PayrollPeriod.isFullMonth(period.startDate, period.endDate) ||
        run.employeeIds.filter(id => id === employeeId).length !== 1 || resultRows.length !== 1 ||
        itemRows.length !== 1 || itemRows[0].status !== 'COMPLETED' || closingRows.length !== 1 ||
        !Array.isArray(preserved) || preserved.length !== run.employeeIds.length)
      throw new ConflictError('O fecho de origem está incompleto ou diverge da competência mensal.');
    const original = preserved.filter(row => row?.employeeId === employeeId);
    if (original.length !== 1 || original[0].id !== result.get('id'))
      throw new ConflictError('O fecho de origem deve preservar um único resultado do trabalhador.');
    const calculation = verifyClosedPayrollResult(companyId, run, result, original[0], evidenceById);
    const snapshot = evidenceById.get(calculation.inputSnapshotId);
    const input = snapshot?.get('snapshotData') as PayrollInputSnapshot | undefined;
    const closingHash = closing.data.closingHash;
    if (calculation.engineVersion !== AO_2026_ENGINE || !input || snapshot?.get('runId') !== run.id ||
        Number(snapshot.get('preparationVersion')) !== run.preparationVersion ||
        input.period?.startDate !== period.startDate || input.period.endDate !== period.endDate ||
        typeof closingHash !== 'string' || !/^[a-f0-9]{64}$/.test(closingHash))
      throw new ConflictError('A preparação e o fecho de origem não conciliam com o motor mensal de 2026.');
    const fiscal = input.data.fiscalIdentity as PayrollFiscalIdentity | undefined;
    const salary = input.data.salaryHistory as { baseSalary?: string } | undefined;
    if (!salary) throw new ConflictError('Falta a base salarial preservada no fecho.');
    entries.push({ runId: run.id, employeeId, name: '', fiscal, originalBase: fiscalText(salary.baseSalary),
      payrollRegime: input.data.payrollRegime, calculation });
    sources.push({ runId: run.id, sequence, closingId: closing.id, resultId: String(result.get('id')),
      inputHash: input.inputHash, resultHash: hash(calculation), closingHash });
  }
  return { sources, prior: reconcileMonthlyPayroll(entries)[0] };
}
