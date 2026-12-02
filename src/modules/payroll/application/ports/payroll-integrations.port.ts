import { PayrollInputSnapshot } from './payroll-calculator.port';
import { RecordStoreContext } from '../../../../shared/application/ports/record-store.port';
import type { PayrollSalaryPreparation } from '../../domain/payroll-preparation';
export interface PayrollSourceReaderPort {
  read(
    companyId: number,
    runId: string,
    employeeId: string,
    startDate: string,
    endDate: string,
    preparation?: PayrollSalaryPreparation,
    monthly?: boolean,
  ): Promise<Omit<PayrollInputSnapshot, 'inputSnapshotId' | 'inputHash'>>;
  prepareSalary?(companyId: number, employeeId: string, startDate: string, endDate: string,
    allowIncomplete?: boolean, monthly?: boolean): Promise<PayrollSalaryPreparation>;
  lockAbsenceInputs?(companyId: number, transaction: RecordStoreContext): Promise<void>;
  assertAbsencePlanCurrent?(snapshot: PayrollInputSnapshot, transaction?: RecordStoreContext): Promise<void>;
  assertMonthlySalaryCurrent?(snapshot: PayrollInputSnapshot, transaction?: RecordStoreContext): Promise<void>;
  assertLegalRulesCurrent?(snapshot: PayrollInputSnapshot, context?: RecordStoreContext): Promise<void>;
}
export interface PayrollLegalRulesPort {
  resolve(
    companyId: number,
    startDate: string,
    endDate: string,
  ): Promise<{
    version: string;
    ruleSetId?: string;
    status?: 'PUBLISHED';
    effectiveFrom?: string;
    effectiveTo?: string | null;
    sourceReference?: string;
    integrityHash?: string;
    rules: Record<string, unknown>;
  }>;
}
export interface PayrollEventPublisherPort {
  publish(event: {
    id: string;
    companyId: number;
    aggregateId: string;
    type: string;
    payload: Record<string, unknown>;
  }): Promise<void>;
}
