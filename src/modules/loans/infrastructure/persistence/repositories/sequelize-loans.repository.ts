import { randomUUID } from 'crypto';
import { Op, QueryTypes, Transaction, UniqueConstraintError } from 'sequelize';
import { sequelize } from '../../../../../infra/database';
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  ValidationError,
} from '../../../../../shared/errors/app.error';
import { EmployeeModel } from '../../../../employees/infrastructure/persistence/models/employee.model';
import { EmploymentContractModel } from '../../../../contracts/infrastructure/persistence/models/employment-contract.model';
import { CompanyModel } from '../../../../tenancy/infrastructure/persistence/models/company.model';
import { PayrollEmployeeResultModel, PayrollPeriodModel, PayrollRunModel } from '../../../../payroll/infrastructure/persistence/models/payroll.models';
import { loanMovementReference, PayrollLoanMovement } from '../../../domain/payroll-loan-movement';
import { RepaymentPlanGenerator } from '../../../domain/services/repayment-plan-generator.service';
import { Money } from '../../../domain/value-objects/money.vo';
import { EmployeeLoanModel } from '../models/employee-loan.model';
import { LoanApplicationModel, LoanType } from '../models/loan-application.model';
import { LoanApprovalModel } from '../models/loan-approval.model';
import { LoanDeductionModel } from '../models/loan-deduction.model';
import { LoanDisbursementModel } from '../models/loan-disbursement.model';
import { LoanInstallmentModel } from '../models/loan-installment.model';
import { LoanLedgerEntryModel } from '../models/loan-ledger-entry.model';
import { LoanOutboxModel } from '../models/loan-outbox.model';
import { LoanPolicyModel } from '../models/loan-policy.model';
import { LoanRenegotiationModel } from '../models/loan-renegotiation.model';
import { LoanRepaymentModel } from '../models/loan-repayment.model';
import { RepaymentPlanModel } from '../models/repayment-plan.model';
import { legacyPayrollAdjustments } from './legacy-payroll-adjustments';

type Frequency = 'MONTHLY' | 'BIWEEKLY' | 'WEEKLY';
type ApplicationInput = {
  employeeId: string;
  loanType: LoanType;
  requestedAmount: string;
  currency: string;
  installmentCount: number;
  fixedInstallmentAmount?: string | null;
  frequency: Frequency;
  firstDueDate: string;
  annualInterestBps?: number;
  reason: string;
};
type RepaymentInput = { amount: string; source: string; externalReference: string; idempotencyKey: string;
  installmentId?: string; payrollMonth?: string; reason?: string };
type RepaymentEvidence = { payrollMonth?: string; payrollRunId?: string; reason?: string };
type PolicyInput = {
  code: string;
  effectiveFrom: string;
  maxAmount: string;
  maxInstallments: number;
  maxActiveLoans: number;
  allowedTypes: LoanType[];
  interestAllowed: boolean;
  maxAnnualInterestBps: number;
  deductionAuthorizationRequired: boolean;
};

const now = (): Date => new Date();
const today = (): string => now().toISOString().slice(0, 10);
const draftLoanStatuses = ['DRAFT', 'PENDING_DISBURSEMENT', 'DISBURSEMENT_FAILED'];
const plannedStatuses = ['PENDING', 'PARTIALLY_PAID'] as const;
const MAX_CENTS = 999_999_999_999_999n;
const toCents = (value: string | number): bigint => {
  const normalized = typeof value === 'number' && Number.isFinite(value) ? value.toFixed(2) : value;
  if (typeof normalized !== 'string' || !/^(0|[1-9]\d*)(\.\d{1,2})?$/.test(normalized)) {
    throw new ValidationError('A valid non-negative monetary amount is required.');
  }
  const [whole, fraction = ''] = normalized.split('.');
  const cents = BigInt(whole) * 100n + BigInt(fraction.padEnd(2, '0'));
  if (cents > MAX_CENTS) throw new ValidationError('Money exceeds the supported database amount.');
  return cents;
};
const centsToString = (value: bigint): string => {
  if (value < 0n) throw new ConflictError('Loan balance cannot become negative.');
  return `${value / 100n}.${String(value % 100n).padStart(2, '0')}`;
};
const reversalMagnitude = (value: string | number): bigint => toCents(String(value).replace(/^-/, ''));
const negativeAmount = (value: string | number): string => {
  const magnitude = toCents(value);
  return magnitude === 0n ? '0.00' : `-${centsToString(magnitude)}`;
};
const dateIsValid = (value: string): boolean => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
  );
};

const withTenant = async <T>(
  companyId: number,
  operation: (transaction: Transaction) => Promise<T>,
): Promise<T> =>
  sequelize.transaction(async (transaction) => {
    if (sequelize.getDialect() === 'postgres') {
      await sequelize.query("SELECT set_config('app.current_tenant', :companyId, true)", {
        replacements: { companyId: String(companyId) },
        type: QueryTypes.SELECT,
        transaction,
      });
    }
    return operation(transaction);
  });

export class SequelizeLoansRepository {
  private readonly planGenerator = new RepaymentPlanGenerator();

  async createApplication(companyId: number, actorUserId: number, input: ApplicationInput) {
    this.validateApplication(input);
    return withTenant(companyId, async (transaction) => {
      await this.lockCompany(companyId, transaction);
      await this.requireEmployee(companyId, input.employeeId, transaction);
      const policy = await this.findPolicy(companyId, today(), transaction, input.loanType);
      if (policy) this.validateAgainstPolicy(input, policy);
      const row = await LoanApplicationModel.create(
        {
          id: randomUUID(),
          companyId,
          ...input,
          annualInterestBps: input.annualInterestBps ?? 0,
          status: 'DRAFT',
          version: 1,
          createdBy: actorUserId,
          createdAt: now(),
          updatedAt: now(),
        },
        { transaction },
      );
      await this.event(transaction, companyId, row.id, 'loans.application.created', {
        employeeId: row.employeeId,
        amount: row.requestedAmount,
        loanType: row.loanType,
      });
      return row;
    });
  }

  async updateApplication(companyId: number, id: string, input: Partial<ApplicationInput>) {
    return withTenant(companyId, async (transaction) => {
      await this.lockCompany(companyId, transaction);
      const application = await this.requireApplication(companyId, id, transaction, true);
      if (application.status !== 'DRAFT')
        throw new ConflictError('Only draft loan applications can be changed.');
      const merged = { ...application.toJSON(), ...input };
      await this.requireEmployee(companyId, merged.employeeId, transaction);
      this.validateApplication(merged);
      const policy = await this.findPolicy(companyId, today(), transaction, merged.loanType);
      if (policy) this.validateAgainstPolicy(merged, policy);
      await application.update(
        { ...input, version: application.version + 1, updatedAt: now() },
        { transaction },
      );
      return application;
    });
  }

  async submitApplication(companyId: number, id: string) {
    return withTenant(companyId, async (transaction) => {
      await this.lockCompany(companyId, transaction);
      const application = await this.requireApplication(companyId, id, transaction, true);
      if (application.status !== 'DRAFT')
        throw new ConflictError('Only draft loan applications can be submitted.');
      const policy = await this.findPolicy(companyId, today(), transaction, application.loanType);
      if (!policy)
        throw new ConflictError(
          'An active loan policy is required before submitting applications.',
        );
      this.validateAgainstPolicy(application, policy);
      await this.requireEligibleEmployee(companyId, application.employeeId, transaction);
      const activeLoans = await EmployeeLoanModel.count({
        where: {
          companyId,
          employeeId: application.employeeId,
          status: { [Op.in]: ['ACTIVE', 'SUSPENDED', ...draftLoanStatuses] },
        },
        transaction,
      });
      if (activeLoans >= policy.maxActiveLoans)
        throw new ConflictError('Employee has reached the active loan limit.');
      const outstanding = await this.getEmployeeOutstanding(
        companyId,
        application.employeeId,
        transaction,
      );
      const requestedCents = toCents(application.requestedAmount);
      if (requestedCents + outstanding > toCents(policy.maxAmount)) {
        throw new ConflictError(
          'Application exceeds the employee borrowing limit after existing obligations.',
        );
      }
      await application.update(
        { status: 'PENDING_APPROVAL', version: application.version + 1, updatedAt: now() },
        { transaction },
      );
      await this.event(transaction, companyId, application.id, 'loans.application.submitted', {
        employeeId: application.employeeId,
        policyVersion: policy.version,
      });
      return application;
    });
  }

  async decideApplication(
    companyId: number,
    actorUserId: number,
    id: string,
    decision: 'APPROVED' | 'REJECTED',
    comments?: string,
  ) {
    return withTenant(companyId, async (transaction) => {
      await this.lockCompany(companyId, transaction);
      const application = await this.requireApplication(companyId, id, transaction, true);
      if (application.status !== 'PENDING_APPROVAL')
        throw new ConflictError('Only pending applications can be decided.');
      if (application.createdBy === actorUserId)
        throw new ForbiddenError('Applicants cannot approve or reject their own application.');
      if (decision === 'APPROVED') {
        const policy = await this.findPolicy(companyId, today(), transaction, application.loanType);
        if (!policy) throw new ConflictError('An active loan policy is required.');
        this.validateAgainstPolicy(application, policy);
        await this.requireEligibleEmployee(companyId, application.employeeId, transaction);
        const activeLoans = await EmployeeLoanModel.count({
          where: {
            companyId,
            employeeId: application.employeeId,
            status: { [Op.in]: ['ACTIVE', 'SUSPENDED', ...draftLoanStatuses] },
          },
          transaction,
        });
        if (activeLoans >= policy.maxActiveLoans)
          throw new ConflictError('Employee has reached the active loan limit.');
        const outstanding = await this.getEmployeeOutstanding(
          companyId,
          application.employeeId,
          transaction,
        );
        if (toCents(application.requestedAmount) + outstanding > toCents(policy.maxAmount)) {
          throw new ConflictError(
            'Application exceeds the employee borrowing limit after existing obligations.',
          );
        }
        await this.createApprovedLoan(companyId, actorUserId, application, policy, transaction);
      } else {
        await application.update(
          { status: 'REJECTED', version: application.version + 1, updatedAt: now() },
          { transaction },
        );
      }
      await LoanApprovalModel.create(
        {
          id: randomUUID(),
          companyId,
          applicationId: application.id,
          approverId: actorUserId,
          decision,
          comments: comments ?? null,
          decidedAt: now(),
        },
        { transaction },
      );
      await this.event(
        transaction,
        companyId,
        application.id,
        `loans.application.${decision.toLowerCase()}`,
        {
          approverId: actorUserId,
        },
      );
      return application;
    });
  }

  async cancelApplication(companyId: number, id: string, actorUserId: number) {
    return withTenant(companyId, async (transaction) => {
      const application = await this.requireApplication(companyId, id, transaction, true);
      if (application.createdBy !== actorUserId)
        throw new ForbiddenError('Only the applicant can cancel this application.');
      if (!['DRAFT', 'PENDING_APPROVAL'].includes(application.status)) {
        throw new ConflictError('This loan application can no longer be cancelled.');
      }
      await application.update(
        { status: 'CANCELLED', version: application.version + 1, updatedAt: now() },
        { transaction },
      );
      await this.event(transaction, companyId, application.id, 'loans.application.cancelled', {});
      return application;
    });
  }

  async getApplication(companyId: number, id: string) {
    return withTenant(companyId, async (transaction) => {
      const application = await this.requireApplication(companyId, id, transaction);
      const approvals = await LoanApprovalModel.findAll({
        where: { companyId, applicationId: id },
        order: [['decidedAt', 'ASC']],
        transaction,
      });
      return { ...application.toJSON(), approvals };
    });
  }

  async listApplications(
    companyId: number,
    query: { employeeId?: string; status?: string; page: number; limit: number },
  ) {
    return withTenant(companyId, async (transaction) => {
      const result = await LoanApplicationModel.findAndCountAll({
        where: {
          companyId,
          ...(query.employeeId ? { employeeId: query.employeeId } : {}),
          ...(query.status ? { status: query.status } : {}),
        },
        order: [['createdAt', 'DESC']],
        limit: query.limit,
        offset: (query.page - 1) * query.limit,
        transaction,
      });
      return { data: result.rows, total: result.count, page: query.page, limit: query.limit };
    });
  }

  async listLoans(
    companyId: number,
    query: { employeeId?: string; status?: string; page: number; limit: number },
  ) {
    return withTenant(companyId, async (transaction) => {
      const result = await EmployeeLoanModel.findAndCountAll({
        where: {
          companyId,
          ...(query.employeeId ? { employeeId: query.employeeId } : {}),
          ...(query.status ? { status: query.status } : {}),
        },
        order: [['createdAt', 'DESC']],
        limit: query.limit,
        offset: (query.page - 1) * query.limit,
        transaction,
      });
      const data = await Promise.all(
        result.rows.map(async (loan) => ({
          ...loan.toJSON(),
          balance: await this.balance(companyId, loan.id, loan.currency, transaction),
        })),
      );
      return { data, total: result.count, page: query.page, limit: query.limit };
    });
  }

  async getLoan(companyId: number, id: string) {
    return withTenant(companyId, async (transaction) => {
      const loan = await this.requireLoan(companyId, id, transaction);
      return {
        ...loan.toJSON(),
        balance: await this.balance(companyId, loan.id, loan.currency, transaction),
      };
    });
  }

  async getBalance(companyId: number, id: string) {
    return withTenant(companyId, async (transaction) => {
      const loan = await this.requireLoan(companyId, id, transaction);
      return { loanId: id, ...(await this.balance(companyId, id, loan.currency, transaction)) };
    });
  }

  async listPlans(companyId: number, loanId: string) {
    return withTenant(companyId, async (transaction) => {
      await this.requireLoan(companyId, loanId, transaction);
      const plans = await RepaymentPlanModel.findAll({
        where: { companyId, loanId },
        order: [['version', 'DESC']],
        transaction,
      });
      const result = [];
      for (const plan of plans) {
        const installments = await LoanInstallmentModel.findAll({
          where: { companyId, planId: plan.id },
          order: [['installmentNumber', 'ASC']],
          transaction,
        });
        result.push({ ...plan.get({ plain: true }), installments });
      }
      return result;
    });
  }

  async listInstallments(companyId: number, loanId: string) {
    return withTenant(companyId, async (transaction) => {
      await this.requireLoan(companyId, loanId, transaction);
      const plan = await RepaymentPlanModel.findOne({
        where: { companyId, loanId, status: 'ACTIVE' },
        order: [['version', 'DESC']],
        transaction,
      });
      if (!plan) return [];
      const installments = await LoanInstallmentModel.findAll({
        where: { companyId, loanId, planId: plan.id },
        order: [['installmentNumber', 'ASC']],
        transaction,
      });
      return Promise.all(
        installments.map(async (installment) => ({
          ...installment.toJSON(),
          paid: await this.installmentPaid(companyId, installment.id, transaction),
        })),
      );
    });
  }

  async requestDisbursement(
    companyId: number,
    actorUserId: number,
    loanId: string,
    input: { paymentReference?: string; idempotencyKey: string },
  ) {
    return withTenant(companyId, async (transaction) => {
      await this.lockCompany(companyId, transaction);
      const loan = await this.requireLoan(companyId, loanId, transaction, true);
      const existing = await LoanDisbursementModel.findOne({
        where: { companyId, idempotencyKey: input.idempotencyKey },
        transaction,
      });
      if (existing) {
        if (
          existing.loanId !== loanId ||
          existing.paymentReference !== (input.paymentReference ?? null)
        ) {
          throw new ConflictError(
            'Disbursement key is already associated with a different request.',
          );
        }
        return existing;
      }
      if (!draftLoanStatuses.includes(loan.status))
        throw new ConflictError('Only approved loans awaiting disbursement can be disbursed.');
      const disbursement = await LoanDisbursementModel.create(
        {
          id: randomUUID(),
          companyId,
          loanId,
          amount: loan.principalAmount,
          paymentReference: input.paymentReference ?? null,
          idempotencyKey: input.idempotencyKey,
          status: 'REQUESTED',
          confirmedAt: null,
          createdBy: actorUserId,
          createdAt: now(),
        },
        { transaction },
      );
      await this.event(transaction, companyId, loan.id, 'loans.disbursement.requested', {
        disbursementId: disbursement.id,
        amount: loan.principalAmount,
      });
      return disbursement;
    });
  }

  async confirmDisbursement(
    companyId: number,
    actorUserId: number,
    loanId: string,
    disbursementId: string,
    paymentReference: string,
  ) {
    return withTenant(companyId, async (transaction) => {
      await this.lockCompany(companyId, transaction);
      const loan = await this.requireLoan(companyId, loanId, transaction, true);
      const disbursement = await LoanDisbursementModel.findOne({
        where: { id: disbursementId, companyId, loanId },
        transaction,
        lock: transaction.LOCK.UPDATE,
      });
      if (!disbursement) throw new NotFoundError('Loan disbursement');
      if (disbursement.status === 'CONFIRMED') return loan;
      if (disbursement.status !== 'REQUESTED' || !draftLoanStatuses.includes(loan.status)) {
        throw new ConflictError('This disbursement cannot be confirmed.');
      }
      if (!paymentReference.trim())
        throw new ValidationError('A confirmed payment reference is required.');
      await LoanLedgerEntryModel.create(
        {
          id: randomUUID(),
          companyId,
          loanId,
          installmentId: null,
          entryType: 'DISBURSEMENT',
          principalAmount: loan.principalAmount,
          interestAmount: '0.00',
          currency: loan.currency,
          source: 'PAYMENT',
          externalReference: paymentReference,
          idempotencyKey: `DISBURSEMENT:${disbursement.id}`,
          occurredAt: now(),
          createdBy: actorUserId,
        },
        { transaction },
      );
      await disbursement.update(
        { status: 'CONFIRMED', paymentReference, confirmedAt: now() },
        { transaction },
      );
      await loan.update(
        { status: 'ACTIVE', disbursedAt: now(), version: loan.version + 1, updatedAt: now() },
        { transaction },
      );
      const application = await this.requireApplication(
        companyId,
        loan.applicationId,
        transaction,
        true,
      );
      await application.update(
        { status: 'ACTIVE', version: application.version + 1, updatedAt: now() },
        { transaction },
      );
      await this.event(transaction, companyId, loan.id, 'loans.disbursement.confirmed', {
        disbursementId,
        paymentReference,
      });
      return loan;
    }).catch((error: unknown) => {
      if (error instanceof UniqueConstraintError)
        throw new ConflictError('Disbursement has already been confirmed.');
      throw error;
    });
  }

  async listDisbursements(companyId: number, loanId: string) {
    return withTenant(companyId, async (transaction) => {
      await this.requireLoan(companyId, loanId, transaction);
      return LoanDisbursementModel.findAll({
        where: { companyId, loanId },
        order: [['createdAt', 'DESC']],
        transaction,
      });
    });
  }

  async registerRepayment(companyId: number, actorUserId: number, loanId: string, input: RepaymentInput) {
    const source = input.source.trim().toUpperCase();
    if (!source || !input.externalReference.trim()) throw new ValidationError('Indique origem e referência do movimento.');
    if (source === 'SETTLEMENT' || source === 'REVERSAL') throw new ValidationError('Use a operação própria do movimento.');
    if (source === 'ADJUSTMENT' && !input.reason?.trim()) throw new ValidationError('O ajuste exige motivo.');
    if (source === 'PAYROLL' ? !input.payrollMonth || input.installmentId : input.payrollMonth)
      throw new ValidationError('O desconto salarial avulso exige competência e não referencia uma prestação.');
    if (input.payrollMonth && !/^\d{4}-(0[1-9]|1[0-2])$/.test(input.payrollMonth))
      throw new ValidationError('Competência salarial inválida.');
    try {
      return await withTenant(companyId, async transaction => {
        await this.lockCompany(companyId, transaction);
        const repayment = await this.registerRepaymentInTransaction(companyId, actorUserId, loanId, input.amount, source,
          input.externalReference, input.idempotencyKey, input.installmentId ?? null, transaction,
          { payrollMonth: input.payrollMonth, reason: input.reason?.trim() });
        return repayment;
      });
    } catch (error) {
      if (error instanceof UniqueConstraintError) throw new ConflictError('A referência do movimento já foi processada.');
      throw error;
    }
  }

  async listRepayments(companyId: number, loanId: string) {
    return withTenant(companyId, async (transaction) => {
      await this.requireLoan(companyId, loanId, transaction);
      return LoanRepaymentModel.findAll({
        where: { companyId, loanId },
        order: [['createdAt', 'DESC']],
        transaction,
      });
    });
  }

  async reverseRepayment(
    companyId: number,
    actorUserId: number,
    loanId: string,
    repaymentId: string,
    reversalReference: string,
    reason: string,
  ) {
    if (!reason?.trim()) throw new ValidationError('O estorno exige motivo.');
    return withTenant(companyId, async (transaction) => {
      await this.lockCompany(companyId, transaction);
      return this.reverseRepaymentInTransaction(companyId, actorUserId, loanId, repaymentId, reversalReference, reason, transaction);
    });
  }

  async reversePayrollClosing(companyId: number, runId: string, actor: number, reason: string,
    lines: Array<{ type: string; sourceReference: string; amount: string }>, transaction: Transaction) {
    const linked = await LoanRepaymentModel.findAll({
      where: { companyId, payrollRunId: runId, source: 'PAYROLL' },
      order: [['createdAt', 'DESC'], ['id', 'DESC']], transaction, lock: transaction.LOCK.UPDATE,
    });
    const repayments = new Map(linked.map(repayment => [repayment.id, repayment]));
    const legacyRepaymentIds = new Set<string>();
    const evidence = new Map<string, string>();
    const deductions = await LoanDeductionModel.findAll({
      where: { companyId, payrollRunId: runId, status: { [Op.in]: ['REQUESTED', 'CONFIRMED', 'PARTIAL'] } },
      transaction, lock: transaction.LOCK.UPDATE,
    });
    for (const deduction of deductions) {
      const reference = `loan-deduction:${deduction.id}`;
      if (deduction.status === 'REQUESTED') {
        evidence.set(reference, String(deduction.requestedAmount));
        continue;
      }
      const historic = await LoanRepaymentModel.findOne({
        where: { companyId, loanId: deduction.loanId, source: 'PAYROLL', externalReference: `${runId}:${deduction.id}` },
        transaction, lock: transaction.LOCK.UPDATE,
      });
      if (!historic || (historic.payrollRunId && historic.payrollRunId !== runId))
        throw new ConflictError('Falta a alocação de um desconto salarial confirmado.');
      repayments.set(historic.id, historic);
      legacyRepaymentIds.add(historic.id);
      evidence.set(reference, String(historic.amount));
    }
    for (const repayment of linked) {
      if (legacyRepaymentIds.has(repayment.id)) continue;
      const reference = repayment.installmentId ? `loan-installment:${repayment.installmentId}` : `loan-repayment:${repayment.id}`;
      if (evidence.has(reference)) throw new ConflictError('Existe mais de um movimento para a mesma linha salarial.');
      evidence.set(reference, String(repayment.amount));
    }
    for (const line of lines) {
      if (!/^loan-(installment|repayment|deduction):/.test(line.sourceReference)) continue;
      const amount = evidence.get(line.sourceReference);
      if (!amount || line.type !== 'DEDUCTION' || toCents(amount) !== toCents(line.amount))
        throw new ConflictError('A memória do fecho e os movimentos de empréstimo exigem reconciliação.');
      evidence.delete(line.sourceReference);
    }
    if (evidence.size) {
      const run = await PayrollRunModel.findOne({ where: { companyId, id: runId, status: 'CLOSED' }, transaction });
      if (run) {
        const adjustments = await legacyPayrollAdjustments(companyId, run.year, run.month, run.employeeIds, transaction);
        const linkedIds = new Set(linked.map(row => row.id));
        for (const movement of [...adjustments.values()].flat()) {
          const reference = `loan-repayment:${movement.id}`;
          const amount = evidence.get(reference);
          if (linkedIds.has(movement.id) && amount && toCents(amount) === toCents(movement.amount)) evidence.delete(reference);
        }
      }
      if (evidence.size) throw new ConflictError('Existem movimentos de empréstimo sem linha salarial no fecho.');
    }
    for (const repayment of repayments.values()) {
      await this.reverseRepaymentInTransaction(companyId, actor, repayment.loanId, repayment.id,
        `payroll-annulment:${runId}:${repayment.id}`, reason, transaction, runId);
    }
    for (const deduction of deductions) {
      await deduction.update({ status: deduction.status === 'REQUESTED' ? 'REJECTED' : 'REVERSED',
        updatedAt: now() }, { transaction });
    }
    return [...repayments.keys()];
  }

  private async reverseRepaymentInTransaction(companyId: number, actorUserId: number, loanId: string, repaymentId: string,
    reversalReference: string, reason: string, transaction: Transaction, payrollRunId?: string) {
      const loan = await this.requireLoan(companyId, loanId, transaction, true);
      const repayment = await LoanRepaymentModel.findOne({
        where: { id: repaymentId, companyId, loanId },
        transaction,
        lock: transaction.LOCK.UPDATE,
      });
      if (!repayment) throw new NotFoundError('Loan repayment');
      if (repayment.status !== 'CONFIRMED') throw new ConflictError('O movimento já foi estornado.');
      if (!['ACTIVE', 'SETTLED', 'SUSPENDED'].includes(loan.status))
        throw new ConflictError('O empréstimo não permite estorno neste estado.');
      if (!payrollRunId && (repayment.payrollRunId || (repayment.source === 'PAYROLL' && !repayment.payrollMonth)))
        throw new ConflictError('O desconto salarial exige anulação conciliada do fecho.');
      if (!reversalReference.trim()) throw new ValidationError('A reversal reference is required.');
      const originals = await LoanLedgerEntryModel.findAll({
        where: { companyId, loanId, source: 'REPAYMENT', externalReference: repayment.id },
        transaction,
      });
      if (!originals.length)
        throw new ConflictError('No ledger allocation exists for this repayment.');
      if (originals[0].currency !== loan.currency)
        throw new ConflictError('Repayment currency does not match the loan.');
      for (const original of originals) {
        await LoanLedgerEntryModel.create(
          {
            id: randomUUID(),
            companyId,
            loanId,
            installmentId: original.installmentId,
            entryType: 'REVERSAL',
            principalAmount: negativeAmount(original.principalAmount),
            interestAmount: negativeAmount(original.interestAmount),
            currency: original.currency,
            source: 'REVERSAL',
            externalReference: reversalReference,
            idempotencyKey: `REVERSAL:${repayment.id}:${original.id}`,
            occurredAt: now(),
            createdBy: actorUserId,
          },
          { transaction },
        );
      }
      await repayment.update({ status: 'REVERSED', reversalReason: reason.trim() }, { transaction });
      if (loan.status === 'SETTLED') {
        await loan.update(
          { status: 'ACTIVE', version: loan.version + 1, updatedAt: now() },
          { transaction },
        );
        const app = await this.requireApplication(companyId, loan.applicationId, transaction);
        await app.update(
          { status: 'ACTIVE', version: app.version + 1, updatedAt: now() },
          { transaction },
        );
        const plan = await RepaymentPlanModel.findOne({ where: { companyId, loanId, status: 'ACTIVE' }, transaction });
        if (plan) await LoanInstallmentModel.update({ status: 'PENDING' },
          { where: { companyId, loanId, planId: plan.id, status: 'CANCELLED' }, transaction });
      }
      const affectedInstallments = [
        ...new Set(
          originals
            .map((entry) => entry.installmentId)
            .filter((value): value is string => value !== null),
        ),
      ];
      for (const installmentId of affectedInstallments) {
        const installment = await LoanInstallmentModel.findOne({
          where: { id: installmentId, companyId, loanId },
          transaction,
          lock: transaction.LOCK.UPDATE,
        });
        if (!installment) continue;
        const paid = await this.installmentPaid(companyId, installmentId, transaction);
        const due = toCents(installment.principalDue) + toCents(installment.interestDue);
        const paidAmount = toCents(paid.principal) + toCents(paid.interest);
        await installment.update(
          {
            status: paidAmount === 0n ? 'PENDING' : paidAmount >= due ? 'PAID' : 'PARTIALLY_PAID',
          },
          { transaction },
        );
      }
      await this.event(transaction, companyId, loan.id, 'loans.repayment.reversed', {
        repaymentId,
        reversalReference,
        reason: reason.trim(),
      });
      return repayment;
  }

  async requestDeductions(
    companyId: number,
    loanId: string,
    actorUserId: number,
    idempotencyKey: string,
  ) {
    return withTenant(companyId, async (transaction) => {
      await this.lockCompany(companyId, transaction);
      const loan = await this.requireLoan(companyId, loanId, transaction, true);
      const existing = await LoanDeductionModel.findOne({
        where: { companyId, idempotencyKey },
        transaction,
      });
      if (existing) {
        if (existing.loanId !== loanId)
          throw new ConflictError('Deduction key is already associated with another loan.');
        return existing;
      }
      if (loan.status !== 'ACTIVE')
        throw new ConflictError('Payroll deductions require an active loan.');
      const plan = await RepaymentPlanModel.findOne({
        where: { companyId, loanId, status: 'ACTIVE' },
        order: [['version', 'DESC']],
        transaction,
      });
      if (!plan) throw new ConflictError('Active repayment plan is unavailable.');
      const installment = await LoanInstallmentModel.findOne({
        where: {
          companyId,
          loanId,
          planId: plan.id,
          status: { [Op.in]: ['PENDING', 'PARTIALLY_PAID'] },
        },
        order: [['dueDate', 'ASC']],
        transaction,
        lock: transaction.LOCK.UPDATE,
      });
      if (!installment)
        throw new ConflictError('No pending installment is available for payroll deduction.');
      const pendingDeduction = await LoanDeductionModel.findOne({
        where: { companyId, installmentId: installment.id, status: 'REQUESTED' },
        transaction,
      });
      if (pendingDeduction)
        throw new ConflictError('A deduction is already pending for this installment.');
      const paid = await this.installmentPaid(companyId, installment.id, transaction);
      const due = toCents(installment.principalDue) + toCents(installment.interestDue);
      const remaining = due - toCents(paid.total);
      if (remaining <= 0n) throw new ConflictError('Installment has already been paid.');
      const deduction = await LoanDeductionModel.create(
        {
          id: randomUUID(),
          companyId,
          loanId,
          installmentId: installment.id,
          payrollRunId: null,
          requestedAmount: centsToString(remaining),
          confirmedAmount: null,
          createdBy: actorUserId,
          status: 'REQUESTED',
          idempotencyKey,
          createdAt: now(),
          updatedAt: now(),
        },
        { transaction },
      );
      await this.event(transaction, companyId, deduction.id, 'loans.payroll-deduction.requested', {
        loanId,
        installmentId: installment.id,
        requestedAmount: deduction.requestedAmount,
      });
      return deduction;
    });
  }

  async confirmDeduction(
    companyId: number,
    actorUserId: number,
    id: string,
    input: { payrollRunId: string; confirmedAmount: string; idempotencyKey: string },
  ) {
    return withTenant(companyId, async (transaction) => {
      await this.lockCompany(companyId, transaction);
      const deduction = await LoanDeductionModel.findOne({
        where: { id, companyId },
        transaction,
        lock: transaction.LOCK.UPDATE,
      });
      if (!deduction) throw new NotFoundError('Payroll deduction');
      const loan = await this.requireLoan(companyId, deduction.loanId, transaction, true);
      const run = await PayrollRunModel.findOne({ where: { companyId, id: input.payrollRunId, status: 'CLOSED' }, transaction });
      const result = run ? await PayrollEmployeeResultModel.findOne({
        where: { companyId, runId: run.id, employeeId: loan.employeeId }, transaction,
      }) : null;
      const evidence = result?.get('calculationSnapshot') as { lines?: Array<{
        sourceReference: string; amount: string; type: string;
      }> } | undefined;
      const matching = evidence?.lines?.find(line => line.type === 'DEDUCTION' &&
        line.sourceReference === `loan-deduction:${id}`);
      if (!run || !matching || toCents(matching.amount) !== toCents(input.confirmedAmount))
        throw new ConflictError('A execução fechada não comprova este desconto.');
      const period = await PayrollPeriodModel.findOne({ where: { companyId, id: run.periodId }, transaction });
      return this.confirmLegacyDeduction(companyId, actorUserId, deduction, input,
        period?.startDate.slice(0, 7), transaction, false);
    });
  }

  async settleLegacyPayrollDeduction(companyId: number, actor: number, runId: string, employeeId: string,
    month: string, id: string, amount: string, transaction: Transaction) {
    const deduction = await LoanDeductionModel.findOne({ where: { companyId, id }, transaction, lock: transaction.LOCK.UPDATE });
    if (!deduction || deduction.payrollRunId !== runId) throw new ConflictError('Desconto legado indisponível para o fecho.');
    const loan = await this.requireLoan(companyId, deduction.loanId, transaction, true);
    const installment = await LoanInstallmentModel.findOne({
      where: { companyId, loanId: loan.id, id: deduction.installmentId }, transaction,
    });
    if (loan.employeeId !== employeeId || installment?.dueDate.slice(0, 7) !== month)
      throw new ConflictError('O desconto legado não pertence ao trabalhador ou à competência.');
    return this.confirmLegacyDeduction(companyId, actor, deduction,
      { payrollRunId: runId, confirmedAmount: amount, idempotencyKey: `payroll:${runId}:${id}` }, month, transaction, true);
  }

  private async confirmLegacyDeduction(companyId: number, actorUserId: number, deduction: LoanDeductionModel,
    input: { payrollRunId: string; confirmedAmount: string; idempotencyKey: string }, month: string | undefined,
    transaction: Transaction, exact: boolean) {
      if (deduction.payrollRunId && deduction.payrollRunId !== input.payrollRunId)
        throw new ConflictError('Deduction is reserved by another payroll execution.');
      if (
        (deduction.status === 'CONFIRMED' || deduction.status === 'PARTIAL') &&
        toCents(String(deduction.confirmedAmount)) !== toCents(input.confirmedAmount)
      )
        throw new ConflictError('Confirmed deduction amount differs from this request.');
      if (deduction.status === 'CONFIRMED' || deduction.status === 'PARTIAL') return deduction;
      if (deduction.status !== 'REQUESTED')
        throw new ConflictError('This payroll deduction cannot be confirmed.');
      const confirmed = toCents(input.confirmedAmount);
      const requested = toCents(deduction.requestedAmount);
      if (confirmed <= 0n || confirmed > requested || (exact && confirmed !== requested))
        throw new ValidationError(
          'Confirmed deduction must be positive and no greater than requested.',
        );
      const repayment = await this.registerRepaymentInTransaction(
        companyId,
        actorUserId,
        deduction.loanId,
        input.confirmedAmount,
        'PAYROLL',
        `${input.payrollRunId}:${deduction.id}`,
        input.idempotencyKey,
        deduction.installmentId,
        transaction,
        { payrollRunId: input.payrollRunId, payrollMonth: month },
      );
      await deduction.update(
        {
          payrollRunId: input.payrollRunId,
          confirmedAmount: input.confirmedAmount,
          status: confirmed === requested ? 'CONFIRMED' : 'PARTIAL',
          updatedAt: now(),
        },
        { transaction },
      );
      await this.event(transaction, companyId, deduction.id, 'loans.payroll-deduction.confirmed', {
        repaymentId: repayment.id,
        payrollRunId: input.payrollRunId,
        amount: input.confirmedAmount,
      });
      return deduction;
  }

  async payrollMovements(companyId: number, employeeId: string, month: string, transaction: Transaction):
  Promise<PayrollLoanMovement[]> {
    const first = `${month}-01`;
    if (!dateIsValid(first)) throw new ValidationError('Competência salarial inválida.');
    const following = new Date(`${first}T00:00:00Z`);
    following.setUTCMonth(following.getUTCMonth() + 1);
    const loans = await EmployeeLoanModel.findAll({
      where: { companyId, employeeId, status: { [Op.in]: ['ACTIVE', 'SETTLED', 'SUSPENDED'] } }, transaction,
    });
    if (!loans.length) return [];
    const active = new Map(loans.filter(loan => loan.status === 'ACTIVE').map(loan => [loan.id, loan]));
    const plans = await RepaymentPlanModel.findAll({
      where: { companyId, loanId: { [Op.in]: [...active.keys()] }, status: 'ACTIVE' }, transaction,
    });
    const installments = await LoanInstallmentModel.findAll({
      where: { companyId, loanId: { [Op.in]: [...active.keys()] }, planId: { [Op.in]: plans.map(plan => plan.id) },
        dueDate: { [Op.gte]: first, [Op.lt]: following.toISOString().slice(0, 10) },
        status: { [Op.in]: [...plannedStatuses] } },
      transaction,
    });
    if (installments.length && await LoanDeductionModel.count({
      where: { companyId, installmentId: installments.map(item => item.id), status: 'REQUESTED',
        payrollRunId: { [Op.ne]: null } }, transaction,
    })) throw new ConflictError('Uma prestação tem um desconto anterior reservado. Conclua ou cancele esse processamento.');
    const remaining = new Map<string, bigint>();
    const items: PayrollLoanMovement[] = [];
    for (const installment of installments) {
      const loan = active.get(installment.loanId)!;
      if (loan.currency !== 'AOA') throw new ConflictError('A folha exige dívida em kwanzas.');
      const paid = await this.installmentPaid(companyId, installment.id, transaction);
      const due = toCents(installment.principalDue) + toCents(installment.interestDue) - toCents(paid.total);
      const available = remaining.get(loan.id) ?? toCents((await this.balance(companyId, loan.id, loan.currency, transaction)).total);
      if (due <= 0n || due > available) throw new ConflictError('As prestações da competência excedem o saldo da dívida.');
      remaining.set(loan.id, available - due);
      items.push({ kind: 'INSTALLMENT', id: installment.id, loanId: loan.id, amount: centsToString(due) });
    }
    const confirmed = await LoanRepaymentModel.findAll({
      where: { companyId, loanId: loans.map(loan => loan.id), source: 'PAYROLL', status: 'CONFIRMED',
        payrollMonth: month, payrollRunId: null, installmentId: null }, transaction,
    });
    const legacy = confirmed.length ? await legacyPayrollAdjustments(companyId, Number(month.slice(0, 4)),
      Number(month.slice(5, 7)), [employeeId], transaction) : new Map<string, Array<{ id: string }>>();
    const previouslyAttributed = new Set([...legacy.values()].flat().map(movement => movement.id));
    for (const repayment of confirmed) {
      if (previouslyAttributed.has(repayment.id)) continue;
      if (repayment.currency !== 'AOA' || toCents(repayment.amount) <= 0n)
        throw new ConflictError('Desconto salarial avulso incompatível com a folha.');
      items.push({ kind: 'AD_HOC', id: repayment.id, loanId: repayment.loanId, amount: centsToString(toCents(repayment.amount)) });
    }
    return items.sort((a, b) => loanMovementReference(a).localeCompare(loanMovementReference(b)));
  }

  async assertPayrollMovementsCurrent(companyId: number, employeeId: string, month: string,
    captured: PayrollLoanMovement[], transaction: Transaction) {
    const current = await this.payrollMovements(companyId, employeeId, month, transaction);
    if (current.length !== captured.length || current.some((item, index) => {
      const previous = captured[index];
      return item.id !== previous.id || item.kind !== previous.kind || item.loanId !== previous.loanId || item.amount !== previous.amount;
    })) throw new ConflictError('As prestações ou os descontos avulsos mudaram. Revalide a folha.');
    return current;
  }

  // Chamado na transacção que fecha a folha, com a empresa já bloqueada.
  async settlePayrollMovements(companyId: number, actor: number, runId: string, employeeId: string, month: string,
    captured: PayrollLoanMovement[], transaction: Transaction) {
    const current = await this.assertPayrollMovementsCurrent(companyId, employeeId, month, captured, transaction);
    for (const item of current) {
      if (item.kind === 'AD_HOC') {
        await LoanRepaymentModel.update({ payrollRunId: runId }, { where: { companyId, id: item.id, payrollRunId: null }, transaction });
        await this.event(transaction, companyId, item.loanId, 'loans.payroll-repayment.associated', {
          repaymentId: item.id, payrollRunId: runId, month, amount: item.amount,
        });
      } else {
        const key = `payroll:${runId}:${item.id}`;
        await this.registerRepaymentInTransaction(companyId, actor, item.loanId, item.amount, 'PAYROLL',
          key, key, item.id, transaction, { payrollRunId: runId, payrollMonth: month });
      }
    }
  }

  async listDeductions(
    companyId: number,
    query: { loanId?: string; status?: string; page: number; limit: number },
  ) {
    return withTenant(companyId, async (transaction) => {
      const result = await LoanDeductionModel.findAndCountAll({
        where: {
          companyId,
          ...(query.loanId ? { loanId: query.loanId } : {}),
          ...(query.status ? { status: query.status } : {}),
        },
        order: [['createdAt', 'DESC']],
        limit: query.limit,
        offset: (query.page - 1) * query.limit,
        transaction,
      });
      return { data: result.rows, total: result.count, page: query.page, limit: query.limit };
    });
  }

  async requestRenegotiation(
    companyId: number,
    actorUserId: number,
    loanId: string,
    input: { installmentCount: number; firstDueDate: string; frequency: Frequency; reason: string },
  ) {
    if (
      !dateIsValid(input.firstDueDate) ||
      input.installmentCount < 1 ||
      input.installmentCount > 240 || input.frequency !== 'MONTHLY'
    ) {
      throw new ValidationError('Invalid renegotiated repayment schedule.');
    }
    return withTenant(companyId, async (transaction) => {
      const loan = await this.requireLoan(companyId, loanId, transaction, true);
      if (loan.status !== 'ACTIVE')
        throw new ConflictError('Only active loans can be renegotiated.');
      const plan = await RepaymentPlanModel.findOne({
        where: { companyId, loanId, status: 'ACTIVE' },
        order: [['version', 'DESC']],
        transaction,
        lock: transaction.LOCK.UPDATE,
      });
      if (!plan) throw new ConflictError('Active repayment plan is unavailable.');
      const pending = await LoanRenegotiationModel.findOne({
        where: { companyId, loanId, status: 'PENDING' },
        transaction,
      });
      if (pending) throw new ConflictError('A renegotiation is already awaiting approval.');
      const request = await LoanRenegotiationModel.create(
        {
          id: randomUUID(),
          companyId,
          loanId,
          previousPlanId: plan.id,
          newPlanId: null,
          ...input,
          status: 'PENDING',
          requestedBy: actorUserId,
          decidedBy: null,
          decidedAt: null,
          createdAt: now(),
        },
        { transaction },
      );
      await this.event(transaction, companyId, request.id, 'loans.renegotiation.requested', {
        loanId,
      });
      return request;
    });
  }

  async decideRenegotiation(
    companyId: number,
    actorUserId: number,
    id: string,
    decision: 'APPROVED' | 'REJECTED',
  ) {
    return withTenant(companyId, async (transaction) => {
      await this.lockCompany(companyId, transaction);
      const request = await LoanRenegotiationModel.findOne({
        where: { id, companyId },
        transaction,
        lock: transaction.LOCK.UPDATE,
      });
      if (!request) throw new NotFoundError('Loan renegotiation');
      if (request.status !== 'PENDING')
        throw new ConflictError('Renegotiation has already been decided.');
      if (request.requestedBy === actorUserId)
        throw new ForbiddenError('Requesters cannot approve their own renegotiation.');
      if (decision === 'REJECTED') {
        await request.update(
          { status: decision, decidedBy: actorUserId, decidedAt: now() },
          { transaction },
        );
        return request;
      }
      const loan = await this.requireLoan(companyId, request.loanId, transaction, true);
      const balance = await this.balance(companyId, loan.id, loan.currency, transaction);
      const principalCents = toCents(balance.principal);
      const interestCents = toCents(balance.interest);
      if (principalCents <= 0n)
        throw new ConflictError('A loan without outstanding principal cannot be renegotiated.');
      const oldPlans = await RepaymentPlanModel.findAll({
        where: { companyId, loanId: loan.id, status: 'ACTIVE' },
        transaction,
      });
      for (const oldPlan of oldPlans) {
        await oldPlan.update({ status: 'SUPERSEDED' }, { transaction });
      }
      if (interestCents > 0n) {
        throw new ConflictError(
          'Renegotiating outstanding interest is not supported; reconcile interest before requesting a new plan.',
        );
      }
      const newPlan = await this.createPlan(
        companyId,
        loan,
        centsToString(principalCents),
        request.installmentCount,
        request.firstDueDate,
        request.frequency,
        0,
        transaction,
      );
      await request.update(
        {
          status: 'APPROVED',
          newPlanId: newPlan.id,
          decidedBy: actorUserId,
          decidedAt: now(),
        },
        { transaction },
      );
      await this.event(transaction, companyId, loan.id, 'loans.renegotiation.approved', {
        renegotiationId: id,
        planId: newPlan.id,
      });
      return request;
    });
  }

  async setLoanStatus(
    companyId: number,
    actorUserId: number,
    id: string,
    action: 'CANCEL' | 'RESUME',
    reason?: string,
  ) {
    return withTenant(companyId, async (transaction) => {
      await this.lockCompany(companyId, transaction);
      const loan = await this.requireLoan(companyId, id, transaction, true);
      if (action === 'CANCEL') {
        if (!reason?.trim()) throw new ValidationError('Indique o motivo do cancelamento.');
        if (!draftLoanStatuses.includes(loan.status) && !['ACTIVE', 'SUSPENDED'].includes(loan.status))
          throw new ConflictError('O empréstimo não permite cancelamento neste estado.');
        if (await LoanRepaymentModel.count({ where: { companyId, loanId: id, status: 'CONFIRMED' }, transaction }))
          throw new ConflictError('Regularize os movimentos confirmados antes de cancelar.');
        const balance = await this.balance(companyId, id, loan.currency, transaction);
        if (toCents(balance.total) > 0n)
          throw new ConflictError('Regularize o desembolso antes de cancelar um empréstimo com saldo.');
        await LoanInstallmentModel.update({ status: 'CANCELLED' }, {
          where: { companyId, loanId: id, status: { [Op.in]: [...plannedStatuses, 'SUSPENDED'] } }, transaction,
        });
        const app = await this.requireApplication(companyId, loan.applicationId, transaction);
        await app.update({ status: 'CANCELLED', version: app.version + 1, updatedAt: now() }, { transaction });
      } else if (action !== 'RESUME' || loan.status !== 'SUSPENDED') {
        throw new ConflictError('A reposição do empréstimo aplica-se apenas a uma suspensão anterior.');
      }
      const next = action === 'CANCEL' ? 'CANCELLED' : 'ACTIVE';
      await loan.update(
        { status: next, version: loan.version + 1, updatedAt: now() },
        { transaction },
      );
      await this.event(transaction, companyId, loan.id, action === 'CANCEL' ? 'loans.loan.cancelled' : 'loans.loan.resumed',
        { actorUserId, reason: reason?.trim() ?? null });
      return loan;
    });
  }

  async setInstallmentStatus(companyId: number, actorUserId: number, loanId: string, installmentId: string,
    input: { action: 'SUSPEND' | 'RESUME'; reason: string }) {
    if (!input.reason?.trim()) throw new ValidationError('A suspensão ou reposição exige motivo.');
    return withTenant(companyId, async transaction => {
      await this.lockCompany(companyId, transaction);
      const loan = await this.requireLoan(companyId, loanId, transaction, true);
      if (loan.status !== 'ACTIVE') throw new ConflictError('O empréstimo deve estar activo.');
      const plan = await RepaymentPlanModel.findOne({ where: { companyId, loanId, status: 'ACTIVE' }, transaction });
      if (!plan) throw new ConflictError('Plano activo indisponível.');
      const installment = await LoanInstallmentModel.findOne({ where: { companyId, loanId, id: installmentId, planId: plan.id },
        transaction, lock: transaction.LOCK.UPDATE });
      if (!installment) throw new NotFoundError('Prestação');
      if (input.action === 'SUSPEND' ? !plannedStatuses.some(status => status === installment.status) : installment.status !== 'SUSPENDED')
        throw new ConflictError('Estado incompatível com a suspensão ou reposição.');
      const paid = input.action === 'RESUME' ? await this.installmentPaid(companyId, installmentId, transaction) : null;
      await installment.update({ status: !paid ? 'SUSPENDED' : toCents(paid.total) > 0n ? 'PARTIALLY_PAID' : 'PENDING' },
        { transaction });
      await this.event(transaction, companyId, installmentId, input.action === 'SUSPEND' ? 'loans.installment.suspended' :
        'loans.installment.resumed', { actorUserId, loanId, reason: input.reason.trim() });
      return installment;
    });
  }

  async settleLoan(companyId: number, actorUserId: number, id: string) {
    return withTenant(companyId, async (transaction) => {
      await this.lockCompany(companyId, transaction);
      const loan = await this.requireLoan(companyId, id, transaction, true);
      if (!['ACTIVE', 'SETTLED'].includes(loan.status)) {
        throw new ConflictError('Only disbursed loans can be settled.');
      }
      const balance = await this.balance(companyId, loan.id, loan.currency, transaction);
      if (loan.status === 'SETTLED') return { loan, balance };
      if (toCents(balance.total) <= 0n) throw new ConflictError('Não existe saldo para liquidar.');
      const key = `settlement:${loan.id}:${loan.version}`;
      const repayment = await this.registerRepaymentInTransaction(companyId, actorUserId, id, balance.total,
        'SETTLEMENT', key, key, null, transaction);
      return { loan: await this.requireLoan(companyId, id, transaction),
        balance: await this.balance(companyId, id, loan.currency, transaction), repayment };
    });
  }

  async listPolicies(companyId: number) {
    return withTenant(companyId, (transaction) =>
      LoanPolicyModel.findAll({
        where: { companyId },
        order: [
          ['code', 'ASC'],
          ['version', 'DESC'],
        ],
        transaction,
      }),
    );
  }

  async createPolicy(companyId: number, actorUserId: number, input: PolicyInput) {
    this.validatePolicy(input);
    return withTenant(companyId, async (transaction) => {
      await this.lockCompany(companyId, transaction);
      const latest = await LoanPolicyModel.findOne({
        where: { companyId, code: input.code },
        order: [['version', 'DESC']],
        transaction,
        lock: transaction.LOCK.UPDATE,
      });
      if (latest?.active)
        await latest.update({ active: false, effectiveTo: input.effectiveFrom }, { transaction });
      const policy = await LoanPolicyModel.create(
        {
          id: randomUUID(),
          companyId,
          ...input,
          version: (latest?.version ?? 0) + 1,
          effectiveTo: null,
          active: true,
          createdBy: actorUserId,
          createdAt: now(),
        },
        { transaction },
      );
      await this.event(transaction, companyId, policy.id, 'loans.policy.created', {
        code: policy.code,
        version: policy.version,
      });
      return policy;
    });
  }

  async simulate(
    companyId: number,
    input: {
      requestedAmount: string;
      currency: string;
      installmentCount: number;
      fixedInstallmentAmount?: string | null;
      firstDueDate: string;
      frequency: Frequency;
      loanType?: LoanType;
      annualInterestBps?: number;
    },
  ) {
    return withTenant(companyId, async (transaction) => {
      const policy = await this.findPolicy(companyId, today(), transaction, input.loanType);
      if (!policy) throw new ConflictError('An active loan policy is required for simulations.');
      if (input.loanType && !policy.allowedTypes.includes(input.loanType)) {
        throw new ValidationError('This loan type is not enabled by the active policy.');
      }
      if (input.currency !== 'AOA')
        throw new ValidationError(
          'Loan currency must be AOA until the company policy explicitly supports another currency.',
        );
      if (toCents(input.requestedAmount) > toCents(policy.maxAmount))
        throw new ValidationError('Amount exceeds active policy maximum.');
      if (input.frequency !== 'MONTHLY') throw new ValidationError('O plano exige vencimentos mensais.');
      const interestBps = input.annualInterestBps ?? 0;
      if (
        (!policy.interestAllowed && interestBps !== 0) ||
        interestBps > policy.maxAnnualInterestBps
      ) {
        throw new ValidationError('Requested interest rate is not enabled by the active policy.');
      }
      const installments = this.planGenerator.generate({
        principal: input.requestedAmount,
        currency: input.currency,
        installmentCount: input.installmentCount,
        firstDueDate: input.firstDueDate,
        frequency: input.frequency,
        annualInterestBps: interestBps,
        fixedInstallmentAmount: input.fixedInstallmentAmount,
      });
      if (installments.length > policy.maxInstallments)
        throw new ValidationError('Installment count exceeds active policy maximum.');
      return {
        totalAmount: centsToString(
          installments.reduce((sum, item) => sum + toCents(item.totalDue), 0n),
        ),
        installments,
        installmentCount: installments.length,
        policyVersion: policy.version,
      };
    });
  }

  async summary(companyId: number) {
    return withTenant(companyId, async (transaction) => {
      const loans = await EmployeeLoanModel.findAll({
        where: {
          companyId,
          status: { [Op.in]: ['ACTIVE', 'SUSPENDED', ...draftLoanStatuses, 'SETTLED'] },
        },
        transaction,
      });
      const result = {
        activeLoans: 0,
        outstandingPrincipal: 0n,
        outstandingInterest: 0n,
        currency: 'AOA',
      };
      for (const loan of loans) {
        if (loan.status === 'ACTIVE' || loan.status === 'SUSPENDED') result.activeLoans += 1;
        if (loan.currency !== result.currency)
          throw new ConflictError('Loan balances cannot be aggregated across currencies.');
        result.currency = loan.currency;
        const balance = await this.balance(companyId, loan.id, loan.currency, transaction);
        result.outstandingPrincipal += toCents(balance.principal);
        result.outstandingInterest += toCents(balance.interest);
      }
      return {
        activeLoans: result.activeLoans,
        currency: result.currency,
        outstandingPrincipal: centsToString(result.outstandingPrincipal),
        outstandingInterest: centsToString(result.outstandingInterest),
        outstandingTotal: centsToString(result.outstandingPrincipal + result.outstandingInterest),
      };
    });
  }

  async outstandingReport(companyId: number, query: { page: number; limit: number }) {
    return withTenant(companyId, async (transaction) => {
      const result = await EmployeeLoanModel.findAndCountAll({
        where: { companyId, status: { [Op.in]: ['ACTIVE', 'SUSPENDED'] } },
        order: [['createdAt', 'DESC']],
        limit: query.limit,
        offset: (query.page - 1) * query.limit,
        transaction,
      });
      const data = await Promise.all(
        result.rows.map(async (loan) => ({
          ...loan.toJSON(),
          balance: await this.balance(companyId, loan.id, loan.currency, transaction),
        })),
      );
      return { data, total: result.count, page: query.page, limit: query.limit };
    });
  }

  async history(companyId: number, loanId: string) {
    return withTenant(companyId, async (transaction) => {
      const loan = await this.requireLoan(companyId, loanId, transaction);
      const ledger = await LoanLedgerEntryModel.findAll({
        where: { companyId, loanId },
        order: [['occurredAt', 'ASC']],
        transaction,
      });
      const approvals = await LoanApprovalModel.findAll({
        where: { companyId, applicationId: loan.applicationId },
        order: [['decidedAt', 'ASC']],
        transaction,
      });
      const disbursements = await LoanDisbursementModel.findAll({
        where: { companyId, loanId },
        order: [['createdAt', 'ASC']],
        transaction,
      });
      return {
        ledger,
        approvals,
        disbursements,
        balance: await this.balance(companyId, loanId, loan.currency, transaction),
      };
    });
  }

  async listLateInstallments(companyId: number, query: { page: number; limit: number }) {
    return withTenant(companyId, async (transaction) => {
      const activePlans = await RepaymentPlanModel.findAll({
        where: { companyId, status: 'ACTIVE' },
        attributes: ['id'],
        raw: true,
        transaction,
      });
      if (!activePlans.length) return { data: [], total: 0, page: query.page, limit: query.limit };
      const result = await LoanInstallmentModel.findAndCountAll({
        where: {
          companyId,
          planId: { [Op.in]: activePlans.map((plan) => plan.id) },
          dueDate: { [Op.lt]: today() },
          status: { [Op.in]: ['PENDING', 'PARTIALLY_PAID'] },
        },
        order: [['dueDate', 'ASC']],
        limit: query.limit,
        offset: (query.page - 1) * query.limit,
        transaction,
      });
      return { data: result.rows, total: result.count, page: query.page, limit: query.limit };
    });
  }

  private async createApprovedLoan(
    companyId: number,
    actorUserId: number,
    application: LoanApplicationModel,
    policy: LoanPolicyModel,
    transaction: Transaction,
  ): Promise<EmployeeLoanModel> {
    const loan = await EmployeeLoanModel.create(
      {
        id: randomUUID(),
        companyId,
        employeeId: application.employeeId,
        applicationId: application.id,
        loanNumber: `LN-${new Date().getUTCFullYear()}-${randomUUID().replace(/-/g, '').slice(0, 12).toUpperCase()}`,
        principalAmount: application.requestedAmount,
        currency: application.currency,
        status: 'DRAFT',
        version: 1,
        disbursedAt: null,
        createdAt: now(),
        updatedAt: now(),
      },
      { transaction },
    );
    const interestBps = policy.interestAllowed ? application.annualInterestBps : 0;
    const plan = await this.createPlan(
      companyId,
      loan,
      application.requestedAmount,
      application.installmentCount,
      application.firstDueDate,
      application.frequency,
      interestBps,
      transaction,
      application.fixedInstallmentAmount,
    );
    await application.update(
      { status: 'APPROVED', version: application.version + 1, updatedAt: now() },
      { transaction },
    );
    await this.event(transaction, companyId, loan.id, 'loans.loan.created', {
      applicationId: application.id,
      loanNumber: loan.loanNumber,
      planId: plan.id,
    });
    return loan;
  }

  private async createPlan(
    companyId: number,
    loan: EmployeeLoanModel,
    principal: string,
    installmentCount: number,
    firstDueDate: string,
    frequency: Frequency,
    annualInterestBps: number,
    transaction: Transaction,
    fixedInstallmentAmount?: string | null,
  ): Promise<RepaymentPlanModel> {
    const current = await RepaymentPlanModel.findOne({
      where: { companyId, loanId: loan.id },
      order: [['version', 'DESC']],
      transaction,
    });
    if (current?.status === 'ACTIVE')
      await current.update({ status: 'SUPERSEDED' }, { transaction });
    const installments = this.planGenerator.generate({
      principal: centsToString(toCents(principal)),
      currency: loan.currency,
      installmentCount,
      firstDueDate,
      frequency,
      annualInterestBps,
      fixedInstallmentAmount,
    });
    const total = installments.reduce((sum, item) => sum + toCents(item.totalDue), 0n);
    const plan = await RepaymentPlanModel.create(
      {
        id: randomUUID(),
        companyId,
        loanId: loan.id,
        version: (current?.version ?? 0) + 1,
        totalAmount: centsToString(total),
        installmentCount: installments.length,
        effectiveFrom: firstDueDate,
        status: 'ACTIVE',
        createdAt: now(),
      },
      { transaction },
    );
    await LoanInstallmentModel.bulkCreate(
      installments.map((item) => ({
        id: randomUUID(),
        companyId,
        loanId: loan.id,
        planId: plan.id,
        installmentNumber: item.number,
        dueDate: item.dueDate,
        principalDue: item.principalDue,
        interestDue: item.interestDue,
        status: 'PENDING' as const,
      })),
      { transaction },
    );
    return plan;
  }

  private async registerRepaymentInTransaction(
    companyId: number,
    actorUserId: number,
    loanId: string,
    amount: string,
    source: string,
    externalReference: string,
    idempotencyKey: string,
    installmentId: string | null,
    transaction: Transaction,
    evidence: RepaymentEvidence = {},
  ): Promise<LoanRepaymentModel> {
    const existing = await LoanRepaymentModel.findOne({
      where: { companyId, source, idempotencyKey },
      transaction,
    });
    if (existing) {
      if (
        existing.loanId !== loanId ||
        existing.externalReference !== externalReference ||
        toCents(existing.amount) !== toCents(amount) ||
        existing.installmentId !== installmentId || existing.payrollMonth !== (evidence.payrollMonth ?? null) ||
        existing.payrollRunId !== (evidence.payrollRunId ?? null) || existing.reason !== (evidence.reason ?? null)
      ) {
        throw new ConflictError(
          'Repayment idempotency key was already used for a different payment.',
        );
      }
      return existing;
    }
    const loan = await this.requireLoan(companyId, loanId, transaction, true);
    if (loan.status !== 'ACTIVE') throw new ConflictError('O movimento exige um empréstimo activo.');
    const cents = toCents(amount);
    if (cents <= 0n) throw new ValidationError('Repayment amount must be positive.');
    const balance = await this.balance(companyId, loan.id, loan.currency, transaction);
    if (cents > toCents(balance.total))
      throw new ConflictError('Repayment exceeds the outstanding loan balance.');
    const repayment = await LoanRepaymentModel.create(
      {
        id: randomUUID(),
        companyId,
        loanId,
        amount,
        currency: loan.currency,
        source,
        externalReference,
        idempotencyKey,
        installmentId,
        payrollMonth: evidence.payrollMonth ?? null,
        payrollRunId: evidence.payrollRunId ?? null,
        reason: evidence.reason ?? null,
        status: 'CONFIRMED',
        createdBy: actorUserId,
        createdAt: now(),
      },
      { transaction },
    );
    if (installmentId) {
      await this.allocateRepayment(companyId, actorUserId, loan, repayment, cents, transaction, installmentId);
    } else {
      const interest = toCents(balance.interest) < cents ? toCents(balance.interest) : cents;
      await LoanLedgerEntryModel.create({
        id: randomUUID(), companyId, loanId, installmentId: null, entryType: 'REPAYMENT',
        principalAmount: centsToString(cents - interest), interestAmount: centsToString(interest), currency: loan.currency,
        source: 'REPAYMENT', externalReference: repayment.id, idempotencyKey: `REPAYMENT:${repayment.id}`,
        occurredAt: now(), createdBy: actorUserId,
      }, { transaction });
    }
    const updatedBalance = await this.balance(companyId, loan.id, loan.currency, transaction);
    if (updatedBalance.total === '0.00') {
      await LoanInstallmentModel.update({ status: 'CANCELLED' }, {
        where: { companyId, loanId, status: { [Op.in]: [...plannedStatuses] } }, transaction,
      });
      await loan.update(
        { status: 'SETTLED', version: loan.version + 1, updatedAt: now() },
        { transaction },
      );
      const application = await this.requireApplication(companyId, loan.applicationId, transaction);
      await application.update(
        { status: 'SETTLED', version: application.version + 1, updatedAt: now() },
        { transaction },
      );
      await this.event(transaction, companyId, loan.id, 'loans.loan.settled', {
        repaymentId: repayment.id,
      });
    }
    await this.event(transaction, companyId, loan.id, 'loans.repayment.confirmed', {
      repaymentId: repayment.id, amount, source, installmentId, ...evidence,
    });
    return repayment;
  }

  private async allocateRepayment(
    companyId: number,
    actorUserId: number,
    loan: EmployeeLoanModel,
    repayment: LoanRepaymentModel,
    amount: bigint,
    transaction: Transaction,
    installmentId: string,
  ): Promise<void> {
    const activePlan = await RepaymentPlanModel.findOne({
      where: { companyId, loanId: loan.id, status: 'ACTIVE' },
      order: [['version', 'DESC']],
      transaction,
    });
    if (!activePlan)
      throw new ConflictError('An active repayment plan is required to allocate repayments.');
    const installments = await LoanInstallmentModel.findAll({
      where: {
        companyId,
        loanId: loan.id,
        planId: activePlan.id,
        id: installmentId,
      },
      order: [['dueDate', 'ASC']],
      transaction,
      lock: transaction.LOCK.UPDATE,
    });
    if (!installments.length) throw new NotFoundError('Loan installment');
    if (!plannedStatuses.some(status => status === installments[0].status))
      throw new ConflictError('A prestação associada deve estar planeada.');
    let remaining = amount;
    for (const installment of installments) {
      if (remaining === 0n) break;
      const paid = await this.installmentPaid(companyId, installment.id, transaction);
      let interestOwed = toCents(installment.interestDue) - toCents(paid.interest);
      let principalOwed = toCents(installment.principalDue) - toCents(paid.principal);
      if (interestOwed < 0n || principalOwed < 0n)
        throw new ConflictError('Installment ledger is inconsistent.');
      const interestPayment = interestOwed < remaining ? interestOwed : remaining;
      remaining -= interestPayment;
      interestOwed -= interestPayment;
      const principalPayment = principalOwed < remaining ? principalOwed : remaining;
      remaining -= principalPayment;
      principalOwed -= principalPayment;
      if (interestPayment + principalPayment > 0n) {
        await LoanLedgerEntryModel.create(
          {
            id: randomUUID(),
            companyId,
            loanId: loan.id,
            installmentId: installment.id,
            entryType: 'REPAYMENT',
            principalAmount: centsToString(principalPayment),
            interestAmount: centsToString(interestPayment),
            currency: loan.currency,
            source: 'REPAYMENT',
            externalReference: repayment.id,
            idempotencyKey: `REPAYMENT:${repayment.id}:${installment.id}`,
            occurredAt: now(),
            createdBy: actorUserId,
          },
          { transaction },
        );
      }
      await installment.update(
        {
          status: principalOwed === 0n && interestOwed === 0n ? 'PAID' : 'PARTIALLY_PAID',
        },
        { transaction },
      );
    }
    if (remaining > 0n)
      throw new ConflictError('Repayment exceeds unpaid amounts in the active plan.');
  }

  private async balance(
    companyId: number,
    loanId: string,
    currency: string,
    transaction: Transaction,
  ) {
    const entries = await LoanLedgerEntryModel.findAll({
      where: { companyId, loanId },
      transaction,
    });
    let principal = 0n;
    let interest = 0n;
    for (const entry of entries) {
      const sign = entry.entryType === 'DISBURSEMENT' || entry.entryType === 'REVERSAL' ? 1n : -1n;
      const magnitude = entry.entryType === 'REVERSAL' ? reversalMagnitude : toCents;
      principal += sign * magnitude(entry.principalAmount);
      interest += sign * magnitude(entry.interestAmount);
    }
    if (principal < 0n || interest < 0n)
      throw new ConflictError('Loan ledger balance cannot be negative.');
    return {
      principal: centsToString(principal),
      interest: centsToString(interest),
      total: centsToString(principal + interest),
      currency,
    };
  }

  private async installmentPaid(
    companyId: number,
    installmentId: string,
    transaction: Transaction,
  ) {
    const entries = await LoanLedgerEntryModel.findAll({
      where: { companyId, installmentId },
      transaction,
    });
    let principal = 0n;
    let interest = 0n;
    for (const entry of entries) {
      const sign = entry.entryType === 'REPAYMENT' ? 1n : entry.entryType === 'REVERSAL' ? -1n : 0n;
      const magnitude = entry.entryType === 'REVERSAL' ? reversalMagnitude : toCents;
      principal += sign * magnitude(entry.principalAmount);
      interest += sign * magnitude(entry.interestAmount);
    }
    return {
      principal: centsToString(principal),
      interest: centsToString(interest),
      total: centsToString(principal + interest),
    };
  }

  private async getEmployeeOutstanding(
    companyId: number,
    employeeId: string,
    transaction: Transaction,
  ): Promise<bigint> {
    const loans = await EmployeeLoanModel.findAll({
      where: {
        companyId,
        employeeId,
        status: { [Op.in]: ['ACTIVE', 'SUSPENDED', ...draftLoanStatuses] },
      },
      transaction,
    });
    let total = 0n;
    for (const loan of loans) {
      if (draftLoanStatuses.includes(loan.status)) {
        total += toCents(loan.principalAmount);
      } else {
        total += toCents(
          (await this.balance(companyId, loan.id, loan.currency, transaction)).total,
        );
      }
    }
    return total;
  }

  private async findPolicy(
    companyId: number,
    date: string,
    transaction: Transaction,
    loanType?: LoanType,
  ) {
    const policies = await LoanPolicyModel.findAll({
      where: {
        companyId,
        active: true,
        effectiveFrom: { [Op.lte]: date },
        [Op.or]: [{ effectiveTo: null }, { effectiveTo: { [Op.gte]: date } }],
      },
      order: [
        ['effectiveFrom', 'DESC'],
        ['version', 'DESC'],
        ['createdAt', 'DESC'],
      ],
      transaction,
    });
    return policies.find((policy) => !loanType || policy.allowedTypes.includes(loanType)) ?? null;
  }

  private validateApplication(input: ApplicationInput): void {
    Money.create(input.requestedAmount, input.currency);
    if (toCents(input.requestedAmount) <= 0n)
      throw new ValidationError('Requested amount must be greater than zero.');
    if (!['LOAN', 'SALARY_ADVANCE', 'EXTRAORDINARY_ADVANCE'].includes(input.loanType)) {
      throw new ValidationError('Unsupported loan type.');
    }
    if (input.frequency !== 'MONTHLY') {
      throw new ValidationError('O plano exige vencimentos mensais.');
    }
    if (
      !Number.isInteger(input.installmentCount) ||
      input.installmentCount < 1 ||
      input.installmentCount > 240
    ) {
      throw new ValidationError('Installment count must be between 1 and 240.');
    }
    if (!dateIsValid(input.firstDueDate))
      throw new ValidationError('A valid first due date is required.');
    if (!input.reason.trim()) throw new ValidationError('Application reason is required.');
    if (!Number.isInteger(input.annualInterestBps ?? 0) || (input.annualInterestBps ?? 0) < 0) {
      throw new ValidationError('Interest rate must be provided in basis points.');
    }
    if (input.fixedInstallmentAmount != null) {
      const fixed = toCents(input.fixedInstallmentAmount);
      if (fixed <= 0n || input.annualInterestBps || input.frequency !== 'MONTHLY')
        throw new ValidationError('A prestação fixa deve ser positiva e aplica-se ao plano mensal sem juros.');
      if (fixed * 240n < toCents(input.requestedAmount))
        throw new ValidationError('A prestação fixa não liquida o empréstimo dentro de 240 meses.');
    }
  }

  private validateAgainstPolicy(input: ApplicationInput, policy: LoanPolicyModel): void {
    if (!policy.allowedTypes.includes(input.loanType))
      throw new ValidationError('This loan type is not enabled by the active policy.');
    if (toCents(input.requestedAmount) > toCents(policy.maxAmount))
      throw new ValidationError('Requested amount exceeds the active policy maximum.');
    const fixed = input.fixedInstallmentAmount == null ? null : toCents(input.fixedInstallmentAmount);
    const count = fixed === null ? input.installmentCount : Number((toCents(input.requestedAmount) + fixed - 1n) / fixed);
    if (count > policy.maxInstallments)
      throw new ValidationError('Installment count exceeds the active policy maximum.');
    if (
      (!policy.interestAllowed && (input.annualInterestBps ?? 0) !== 0) ||
      (input.annualInterestBps ?? 0) > policy.maxAnnualInterestBps
    ) {
      throw new ValidationError('Interest rate is not enabled by the active policy.');
    }
    if (input.currency !== 'AOA')
      throw new ValidationError(
        'Loan currency must be AOA until the company policy explicitly supports another currency.',
      );
  }

  private validatePolicy(input: PolicyInput): void {
    if (!input.code.trim() || !dateIsValid(input.effectiveFrom))
      throw new ValidationError('Policy code and effective date are required.');
    if (toCents(input.maxAmount) <= 0n)
      throw new ValidationError('Policy maximum amount must be positive.');
    if (
      !Number.isInteger(input.maxInstallments) ||
      input.maxInstallments < 1 ||
      input.maxInstallments > 240
    ) {
      throw new ValidationError('Policy maximum installments must be between 1 and 240.');
    }
    if (
      !Number.isInteger(input.maxActiveLoans) ||
      input.maxActiveLoans < 1 ||
      input.maxActiveLoans > 100
    ) {
      throw new ValidationError('Policy maximum active loans must be between 1 and 100.');
    }
    if (!input.allowedTypes.length)
      throw new ValidationError('At least one loan type must be enabled.');
    if (!input.interestAllowed && input.maxAnnualInterestBps !== 0) {
      throw new ValidationError(
        'Interest must be disabled or have an explicit permitted maximum rate.',
      );
    }
    if (!Number.isInteger(input.maxAnnualInterestBps) || input.maxAnnualInterestBps < 0) {
      throw new ValidationError('Maximum interest must be expressed as non-negative basis points.');
    }
  }

  private async requireEmployee(companyId: number, employeeId: string, transaction: Transaction) {
    const employee = await EmployeeModel.findOne({
      where: { id: employeeId, companyId },
      transaction,
      lock: transaction.LOCK.UPDATE,
    });
    if (!employee) throw new NotFoundError('Employee');
    return employee;
  }

  private async requireEligibleEmployee(
    companyId: number,
    employeeId: string,
    transaction: Transaction,
  ) {
    const employee = await this.requireEmployee(companyId, employeeId, transaction);
    if (employee.status !== 'ACTIVE')
      throw new ConflictError('Only active employees may receive a new loan.');
    const contract = await EmploymentContractModel.findOne({
      where: {
        companyId,
        employeeId,
        status: 'ACTIVE',
        startDate: { [Op.lte]: today() },
        [Op.or]: [{ endDate: null }, { endDate: { [Op.gte]: today() } }],
      },
      order: [['startDate', 'DESC']],
      transaction,
    });
    if (!contract)
      throw new ConflictError('An active employment contract is required for loan eligibility.');
    return { employee, contract };
  }

  private async requireApplication(
    companyId: number,
    id: string,
    transaction: Transaction,
    lock = false,
  ) {
    const application = await LoanApplicationModel.findOne({
      where: { companyId, id },
      transaction,
      ...(lock ? { lock: transaction.LOCK.UPDATE } : {}),
    });
    if (!application) throw new NotFoundError('Loan application');
    return application;
  }

  private async requireLoan(companyId: number, id: string, transaction: Transaction, lock = false) {
    const loan = await EmployeeLoanModel.findOne({
      where: { companyId, id },
      transaction,
      ...(lock ? { lock: transaction.LOCK.UPDATE } : {}),
    });
    if (!loan) throw new NotFoundError('Employee loan');
    return loan;
  }

  private async lockCompany(companyId: number, transaction: Transaction): Promise<void> {
    const company = await CompanyModel.findByPk(companyId, {
      attributes: ['id'],
      transaction,
      ...(sequelize.getDialect() === 'sqlite' ? {} : { lock: transaction.LOCK.UPDATE }),
    });
    if (!company) throw new NotFoundError('Company');
  }

  private async event(
    transaction: Transaction,
    companyId: number,
    aggregateId: string,
    eventType: string,
    payload: Record<string, unknown>,
  ): Promise<void> {
    await LoanOutboxModel.create(
      { companyId, aggregateId, eventType, payload, occurredAt: now(), publishedAt: null },
      { transaction },
    );
  }
}
