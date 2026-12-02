import { Op, Transaction } from 'sequelize';
import { PayrollEmployeeResultModel, PayrollRunModel } from '../../../../payroll/infrastructure/persistence/models/payroll.models';
import { LoanRepaymentModel } from '../models/loan-repayment.model';
import { EmployeeLoanModel } from '../models/employee-loan.model';
import { ConflictError } from '../../../../../shared/errors/app.error';
import { cents, money } from '../../../../payroll/domain/payroll-result';

export const legacyPayrollEngines = new Set(['1.0.0', '1.0.1']);
type LegacyMovement = { id: string; amount: string };

/** Assign ad hoc movements to the first eligible historical closing, without editing it. */
export async function legacyPayrollAdjustments(companyId: number, year: number, month: number,
  employeeIds: string[], transaction: Transaction) {
  const byResult = new Map<string, LegacyMovement[]>();
  if (!employeeIds.length) return byResult;
  const runs = await PayrollRunModel.findAll({
    where: { companyId, year, month, status: 'CLOSED', runType: { [Op.ne]: 'SIMULATION' } },
    order: [['sequence', 'ASC'], ['id', 'ASC']], transaction,
  });
  if (!runs.length) return byResult;
  const results = await PayrollEmployeeResultModel.findAll({
    where: { companyId, employeeId: employeeIds, runId: runs.map(run => run.id) }, transaction,
  });
  const runOrder = new Map(runs.map((run, index) => [run.id, index]));
  results.sort((a, b) => runOrder.get(String(a.get('runId')))! - runOrder.get(String(b.get('runId')))!);
  const first = new Map<string, PayrollEmployeeResultModel>();
  const represented = new Set<string>();
  for (const result of results) {
    const employeeId = String(result.get('employeeId'));
    const snapshot = result.get('calculationSnapshot') as { engineVersion?: string; lines?: Array<{ sourceReference?: string }> };
    if (!first.has(employeeId) && legacyPayrollEngines.has(snapshot?.engineVersion ?? '') && Array.isArray(snapshot.lines)) {
      first.set(employeeId, result);
      byResult.set(String(result.get('id')), []);
    }
    for (const line of snapshot?.lines ?? []) {
      if (typeof line.sourceReference === 'string') represented.add(line.sourceReference.replace(/^loan-carried:/, ''));
    }
  }
  if (!byResult.size) return byResult;
  const loans = await EmployeeLoanModel.findAll({ where: { companyId, employeeId: [...first.keys()] }, transaction });
  if (!loans.length) return byResult;
  const employeeByLoan = new Map(loans.map(loan => [loan.id, loan.employeeId]));
  const competence = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}`;
  const movements = await LoanRepaymentModel.findAll({
    where: { companyId, loanId: [...employeeByLoan.keys()], source: 'PAYROLL', payrollMonth: competence,
      status: 'CONFIRMED', installmentId: null },
    order: [['id', 'ASC']], transaction,
  });
  for (const movement of movements) {
    const result = first.get(employeeByLoan.get(movement.loanId)!)!;
    if ((movement.payrollRunId && movement.payrollRunId !== result.get('runId')) ||
        represented.has(`loan-repayment:${movement.id}`)) continue;
    const deductionId = movement.externalReference?.split(':')[1];
    if (deductionId && represented.has(`loan-deduction:${deductionId}`)) continue;
    if (movement.currency !== 'AOA' || cents(String(movement.amount)) <= 0n)
      throw new ConflictError('O desconto salarial avulso exige reconciliação.');
    byResult.get(String(result.get('id')))!.push({ id: movement.id, amount: money(cents(String(movement.amount))) });
  }
  return byResult;
}
