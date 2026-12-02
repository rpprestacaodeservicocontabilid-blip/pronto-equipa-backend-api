import {
  PayrollPersistencePort,
  PayrollWorkflowRecord,
  PayrollWorkflowCollection,
  PayrollRunRecord,
  PayrollPeriodRecord,
  PayrollResultRecord,
  PayrollInputRecord,
  PayrollOutboxRecord,
  PayrollYearRecord,
} from '../../../application/ports/payroll-persistence.port';
import { RecordQuery, RecordStoreContext } from '../../../../../shared/application/ports/record-store.port';
import { lockAbsenceSchedule } from '../../../../attendance/infrastructure/persistence/repositories/sequelize-absence.repository';
import { SequelizeRecordCollections } from '../../../../../shared/infrastructure/persistence/sequelize-record-collections';
import {
  SequelizeRecordStore,
  resolveRecordTransaction,
} from '../../../../../shared/infrastructure/persistence/sequelize-record-store';
import { EmployeeModel } from '../../../../employees/infrastructure/persistence/models/employee.model';
import { LoanDeductionModel } from '../../../../loans/infrastructure/persistence/models/loan-deduction.model';
import {
  PayrollRunModel,
  PayrollYearModel,
  PayrollPeriodModel,
  PayrollEmployeeResultModel,
  PayrollInputSnapshotModel,
  PayrollOutboxModel,
} from '../models/payroll.models';
import {
  PayrollAdjustment,
  PayrollApproval,
  PayrollAnnulment,
  PayrollBatch,
  PayrollCalculation,
  PayrollClosing,
  PayrollInstruction,
  PayrollIssue,
  PayrollItem,
  PayrollLine,
  PayrollPolicy,
  PayrollExport,
  PayrollPreparation,
} from '../models/payroll-workflow.models';
export class SequelizePayrollPersistence
  extends SequelizeRecordCollections<PayrollWorkflowRecord, PayrollWorkflowCollection>
  implements PayrollPersistencePort
{
  readonly runs = new SequelizeRecordStore<PayrollRunRecord>(PayrollRunModel, 'payroll');
  readonly years = new SequelizeRecordStore<PayrollYearRecord>(PayrollYearModel, 'payroll');
  private readonly employees = new SequelizeRecordStore<{ id: string }>(EmployeeModel, 'payroll');
  readonly periods = new SequelizeRecordStore<PayrollPeriodRecord>(PayrollPeriodModel, 'payroll');
  readonly results = new SequelizeRecordStore<PayrollResultRecord>(
    PayrollEmployeeResultModel,
    'payroll',
  );
  readonly inputs = new SequelizeRecordStore<PayrollInputRecord>(
    PayrollInputSnapshotModel,
    'payroll',
  );
  readonly outbox = new SequelizeRecordStore<PayrollOutboxRecord>(PayrollOutboxModel, 'payroll');
  constructor() {
    super(
      {
        payrollAdjustment: PayrollAdjustment,
        payrollApproval: PayrollApproval,
        payrollAnnulment: PayrollAnnulment,
        payrollBatch: PayrollBatch,
        payrollCalculation: PayrollCalculation,
        payrollClosing: PayrollClosing,
        payrollInstruction: PayrollInstruction,
        payrollIssue: PayrollIssue,
        payrollItem: PayrollItem,
        payrollLine: PayrollLine,
        payrollPolicy: PayrollPolicy,
        payrollExport: PayrollExport,
        payrollPreparation: PayrollPreparation,
      },
      'payroll',
    );
  }
  async employeeCount(query: RecordQuery) {
    return Number(
      await this.employees.count(query),
    );
  }
  async employeeIds(query: RecordQuery) {
    return (await this.employees.findAll(query)).map(row => row.id);
  }
  async releaseLoans(changes: { payrollRunId: null }, query: RecordQuery) {
    const [count] = await LoanDeductionModel.update(changes, {
      where: query.where || {},
      transaction: resolveRecordTransaction(query.transaction),
    });
    return count;
  }
  async lockCompany(companyId: number, context: RecordStoreContext) {
    await lockAbsenceSchedule(companyId, resolveRecordTransaction(context)!);
  }
}
