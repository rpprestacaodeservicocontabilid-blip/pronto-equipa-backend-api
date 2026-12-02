import { Transaction } from 'sequelize';
import { ConflictError, ValidationError } from '../../../../shared/errors/app.error';
import { LoanDeductionModel } from '../../../loans/infrastructure/persistence/models/loan-deduction.model';
import { SequelizeLoansRepository } from '../../../loans/infrastructure/persistence/repositories/sequelize-loans.repository';
import {
  PayrollCalculationResult,
  PayrollInputSnapshot,
} from '../../application/ports/payroll-calculator.port';
import { cents } from '../../domain/payroll-result';
import { isAutomaticLoanReference, loanMovementReference, PayrollLoanMovement } from '../../../loans/domain/payroll-loan-movement';

function verifyAutomaticLoanLines(snapshot: PayrollInputSnapshot, result: PayrollCalculationResult) {
  const captured = snapshot.data.automaticLoanDeductions as PayrollLoanMovement[] | undefined;
  const carried = snapshot.data.carriedLoanDeductions as Array<{ sourceReference: string; amount: string }> | undefined;
  const expected = new Map<string, string>([
    ...(captured ?? []).map(item => [loanMovementReference(item), item.amount] as const),
    ...(carried ?? []).map(item => [`loan-carried:${item.sourceReference}`, item.amount] as const),
  ]);
  for (const line of result.lines) {
    if (!isAutomaticLoanReference(line.sourceReference) && !line.sourceReference.startsWith('loan-carried:')) continue;
    const amount = expected.get(line.sourceReference);
    if (!amount || line.type !== 'DEDUCTION' || cents(amount) <= 0n || cents(line.amount) !== cents(amount))
      throw new ConflictError('O desconto salarial difere do valor integral capturado.');
    expected.delete(line.sourceReference);
  }
  if (expected.size) throw new ConflictError('A folha omitiu descontos de empréstimo capturados.');
}

export async function assertPayrollLoanDeductionsCurrent(companyId: number, runId: string,
  snapshot: PayrollInputSnapshot, result: PayrollCalculationResult, transaction: Transaction) {
  verifyAutomaticLoanLines(snapshot, result);
  if (Array.isArray(snapshot.data.automaticLoanDeductions) && snapshot.data.historicalLoanCalculation !== true)
    await new SequelizeLoansRepository().assertPayrollMovementsCurrent(companyId, snapshot.employeeId,
      snapshot.period.startDate.slice(0, 7), snapshot.data.automaticLoanDeductions as PayrollLoanMovement[], transaction);
  for (const line of result.lines.filter(item => item.sourceReference.startsWith('loan-deduction:'))) {
    const id = line.sourceReference.slice('loan-deduction:'.length);
    const row = await LoanDeductionModel.findOne({ where: { companyId, id, payrollRunId: runId }, transaction });
    if (!row || row.status !== 'REQUESTED' || line.type !== 'DEDUCTION' ||
        cents(String(row.requestedAmount)) !== cents(line.amount))
      throw new ConflictError('O desconto reservado já não corresponde ao cálculo.');
  }
}

export async function reservePayrollLoanDeductions(
  companyId: number,
  runId: string,
  snapshot: PayrollInputSnapshot,
  result: PayrollCalculationResult,
  transaction: Transaction,
  simulation = false,
) {
  verifyAutomaticLoanLines(snapshot, result);
  const captured = Array.isArray(snapshot.data.loanDeductions)
    ? (snapshot.data.loanDeductions as Array<Record<string, unknown>>)
    : [];
  const reserved: LoanDeductionModel[] = [];
  const seen = new Set<string>();
  for (const line of result.lines) {
    if (isAutomaticLoanReference(line.sourceReference) || line.sourceReference.startsWith('loan-carried:')) continue;
    if (line.code.startsWith('LOAN_') && !line.sourceReference.startsWith('loan-deduction:'))
      throw new ValidationError('Loan deductions require a reserved loans reference.');
    if (!line.sourceReference.startsWith('loan-deduction:')) continue;
    if (line.type !== 'DEDUCTION')
      throw new ValidationError('Loan references can only be used by deduction lines.');
    const id = line.sourceReference.slice('loan-deduction:'.length);
    if (seen.has(id)) throw new ConflictError('A loan deduction cannot appear twice in a result.');
    seen.add(id);
    if (!captured.some((row) => row.id === id))
      throw new ConflictError('Loan deduction was not present in the input snapshot.');
    const deduction = await LoanDeductionModel.findOne({
      where: { companyId, id },
      transaction,
      lock: transaction.LOCK.UPDATE,
    });
    if (
      !deduction ||
      deduction.status !== 'REQUESTED' ||
      (deduction.payrollRunId && deduction.payrollRunId !== runId) ||
      cents(line.amount) <= 0n ||
      cents(line.amount) !== cents(String(deduction.requestedAmount))
    )
      throw new ConflictError('Loan deduction is unavailable or exceeds the authorized amount.');
    reserved.push(deduction);
  }
  if (!simulation)
    for (const deduction of reserved)
      await deduction.update({ payrollRunId: runId }, { transaction });
}

export async function settlePayrollLoansInTransaction(companyId: number, runId: string, actor: number,
  snapshot: PayrollInputSnapshot, result: PayrollCalculationResult, transaction: Transaction) {
  verifyAutomaticLoanLines(snapshot, result);
  const repository = new SequelizeLoansRepository();
  const month = snapshot.period.startDate.slice(0, 7);
  if (Array.isArray(snapshot.data.automaticLoanDeductions)) {
    if (snapshot.data.historicalLoanCalculation !== true)
      await repository.settlePayrollMovements(companyId, actor, runId, snapshot.employeeId, month,
        snapshot.data.automaticLoanDeductions as PayrollLoanMovement[], transaction);
  } else {
    for (const line of result.lines.filter(item => item.sourceReference.startsWith('loan-deduction:'))) {
      if (line.type !== 'DEDUCTION') throw new ConflictError('Rubrica de desconto incompatível.');
      await repository.settleLegacyPayrollDeduction(companyId, actor, runId, snapshot.employeeId, month,
        line.sourceReference.slice('loan-deduction:'.length), line.amount, transaction);
    }
  }
}
export async function settlePayrollLoanDeductions(
  companyId: number,
  runId: string,
  actor: number,
  results: Array<Record<string, unknown>>,
) {
  const repository = new SequelizeLoansRepository();
  for (const result of results) {
    const snapshot = result.calculationSnapshot as PayrollCalculationResult;
    for (const line of snapshot.lines) {
      if (!line.sourceReference.startsWith('loan-deduction:')) continue;
      const id = line.sourceReference.slice('loan-deduction:'.length);
      // confirmDeduction is idempotent; reservation was committed atomically
      // with the employee calculation and cannot belong to another run.
      await repository.confirmDeduction(companyId, actor, id, {
        payrollRunId: runId,
        confirmedAmount: line.amount,
        idempotencyKey: `payroll:${runId}:${id}`,
      });
    }
  }
}
