import { ReportDataRow } from '../../application/ports/report-source.port';

import { Op, WhereOptions, Transaction, Model } from 'sequelize';

import { withTenantTransaction } from '../../../../shared/infrastructure/persistence/sequelize-tenant-transaction';
import { EmployeeModel } from '../../../employees/infrastructure/persistence/models/employee.model';
import { businessDate } from '../../../../shared/utils/business-date';
import { NotFoundError } from '../../../../shared/errors/app.error';
import { EmploymentContractModel } from '../../../contracts/infrastructure/persistence/models/employment-contract.model';
import { addCivilDays, remainingCivilDays } from '../../../contracts/domain/value-objects/contract-expiration';
import { AttendanceEntityModel } from '../../../attendance/infrastructure/persistence/models/attendance-entity.model';
import { AttendanceRecordModel } from '../../../attendance/infrastructure/persistence/models/attendance-record.model';
import { LeaveRequestModel } from '../../../leave/infrastructure/persistence/models/leave-request.model';
import { LeaveRequestPeriodModel } from '../../../leave/infrastructure/persistence/models/leave-request-period.model';
import { APPROVED_LEAVE_STATUSES } from '../../../leave/domain/value-objects/leave-status.vo';
import { CompanyModel } from '../../../tenancy/infrastructure/persistence/models/company.model';
import {
  PayrollRunModel,
  PayrollEmployeeResultModel,
  PayrollPeriodModel,
} from '../../../payroll/infrastructure/persistence/models/payroll.models';
import {
  PayrollPaymentInstructionModel,
  PayrollPaymentTransactionModel,
  PayrollPaymentReturnModel,
} from '../../../payments/infrastructure/persistence/models/payment.models';
import { EmployeeLoanModel } from '../../../loans/infrastructure/persistence/models/employee-loan.model';
import {
  PayslipModel,
  PayslipPublicationModel,
  PayslipDeliveryModel,
} from '../../../payslips/infrastructure/persistence/models/payslips.models';
import { ReportDefinition } from '../../domain/report-catalog';

import { ReportFilters } from '../../application/dto/report-filters';
import { ReportSourcePort } from '../../application/ports/report-source.port';
import { cents, money, signedCents } from '../../../payroll/domain/payroll-result';
import { countsByStatus, monthRange, workforceIndicators } from '../../domain/workspace-analytics';
import { SequelizeSalaryAnalytics } from './sequelize-salary-analytics';
import { validateReportPeriod } from '../../domain/report-period-filters';

const timestampBounds = (filters: ReportFilters) => ({
  ...(filters.from ? { [Op.gte]: new Date(filters.from + 'T00:00:00+01:00') } : {}),
  ...(filters.to ? { [Op.lt]: new Date(Date.parse(filters.to + 'T00:00:00+01:00') + 86400000) } : {}),
});

function reportRow(model: Model): ReportDataRow {
  const data: unknown = model.get({ plain: true });
  if (!data || typeof data !== 'object' || Array.isArray(data))
    throw new Error('Invalid report projection.');
  return data as ReportDataRow;
}
export class SequelizeReportSource implements ReportSourcePort {
  private readonly salary = new SequelizeSalaryAnalytics();

  constructor(private readonly clock = () => new Date()) {}

  companyName(companyId: number) {
    return withTenantTransaction(companyId, async transaction => {
      const company = await CompanyModel.findByPk(companyId, { attributes: ['name'], transaction });
      if (!company) throw new NotFoundError('Empresa');
      return company.name;
    });
  }

  async dashboardData(companyId: number, filters: ReportFilters, includePayroll = true) {
    validateReportPeriod(filters);
    return withTenantTransaction(companyId, async transaction => {
      const where = { companyId, ...(filters.departmentId ? { departmentId: filters.departmentId } : {}),
        ...(filters.employeeId ? { id: filters.employeeId } : {}) };
      const employees = await EmployeeModel.findAll({ where: { ...where, archivedAt: null },
        attributes: ['id', 'status', 'departmentId', 'organizationDepartmentId'], transaction });
      const workforce = workforceIndicators(employees);
      const matchingIds = filters.departmentId ? (await EmployeeModel.findAll({
        where, attributes: ['id'], transaction,
      })).map(row => row.id) : filters.employeeId ? [filters.employeeId] : undefined;
      const month = filters.month ?? (filters.to ?? filters.from ?? businessDate(this.clock())).slice(0, 7);
      const [attendance, workspacePayroll] = await Promise.all([
        this.attendance(companyId, month, matchingIds, transaction),
        includePayroll ? this.salary.workspace(companyId, filters, matchingIds && new Set(matchingIds), transaction) : undefined,
      ]);
      return { active: workforce.active, employees: workforce.total, workforce, attendance, workspacePayroll,
        payroll: workspacePayroll?.closed ? [workspacePayroll.closed] : [] };
    });
  }

  private async attendance(companyId: number, month: string, ids: string[] | undefined, transaction: Transaction) {
    const range = monthRange(month);
    const employee = ids ? { employeeId: { [Op.in]: ids } } : {};
    const [absences, requests] = await Promise.all([
      AttendanceEntityModel.findAll({ where: { companyId, type: 'ABSENCE', ...employee,
        periodStart: { [Op.lte]: range.to }, periodEnd: { [Op.gte]: range.from } }, attributes: ['status'], transaction }),
      LeaveRequestModel.findAll({ where: { companyId, leaveType: 'ANNUAL', ...employee,
        startDate: { [Op.lte]: range.to }, endDate: { [Op.gte]: range.from } },
        attributes: ['id', 'employeeId', 'status'], transaction }),
    ]);
    const periods = requests.length ? await LeaveRequestPeriodModel.findAll({
      where: { companyId, requestId: requests.map(request => request.id) },
      attributes: ['requestId', 'startDate', 'endDate'], transaction,
    }) : [];
    const split = new Set(periods.map(period => period.requestId));
    const overlaps = new Set(periods.filter(period => period.startDate <= range.to && period.endDate >= range.from)
      .map(period => period.requestId));
    const vacation = requests.filter(request => !split.has(request.id) || overlaps.has(request.id));
    return { month, ...range, absenceRecords: absences.filter(row => row.status !== 'CANCELLED').length,
      workersOnVacation: new Set(vacation.filter(row => APPROVED_LEAVE_STATUSES.some(status => status === row.status))
        .map(row => row.employeeId)).size,
      absencesByStatus: countsByStatus(absences), vacationRequestsByStatus: countsByStatus(vacation) };
  }

  async readSource(
    companyId: number,
    report: ReportDefinition,
    filters: ReportFilters,
  ): Promise<ReportDataRow[]> {
    validateReportPeriod(filters, report);
    const limit = Math.max(1, Math.min(Number(filters.limit || 1000), 5000));
    return withTenantTransaction(companyId, async (transaction) => {
      const departmentEmployees = filters.departmentId
        ? await EmployeeModel.findAll({
            where: { companyId, departmentId: filters.departmentId },
            attributes: ['id'],
            transaction,
          })
        : null;
      const departmentEmployeeIds = departmentEmployees?.map((employee) => employee.id) || null;
      const whereFor = (field?: string): WhereOptions => {
        const where: Record<string, unknown> = { companyId };
        if (filters.employeeId) where.employeeId = filters.employeeId;
        if (departmentEmployeeIds)
          where.employeeId = filters.employeeId
            ? departmentEmployeeIds.includes(filters.employeeId)
              ? filters.employeeId
              : '00000000-0000-0000-0000-000000000000'
            : { [Op.in]: departmentEmployeeIds };
        if (field && (filters.from || filters.to))
          where[field] = field === 'createdAt' ? timestampBounds(filters) : {
            ...(filters.from ? { [Op.gte]: filters.from } : {}),
            ...(filters.to ? { [Op.lte]: filters.to } : {}),
          };
        if (filters.status && !['payroll', 'attendance'].includes(report.source)) where.status = filters.status;
        return where as WhereOptions;
      };
      switch (report.source) {
        case 'employees': {
          const where: Record<string, unknown> = { companyId };
          if (['RPT-HR-001', 'RPT-HR-002'].includes(report.code)) where.archivedAt = null;
          if (filters.employeeId) where.id = filters.employeeId;
          if (filters.departmentId) where.departmentId = filters.departmentId;
          if (filters.status) where.status = filters.status;
          const dateField = report.code === 'RPT-HR-004' ? 'terminationDate' : 'admissionDate';
          if (report.code === 'RPT-HR-004') where[dateField] = { [Op.ne]: null };
          if (filters.from || filters.to)
            where[dateField] = {
              ...(filters.from ? { [Op.gte]: filters.from } : {}),
              ...(filters.to ? { [Op.lte]: filters.to } : {}),
            };
          const rows = await EmployeeModel.findAll({
            where: where as WhereOptions,
            attributes: [
              'id',
              'employeeNumber',
              'firstName',
              'lastName',
              'admissionDate',
              'terminationDate',
              'departmentId',
              ...(report.code === 'RPT-HR-002' ? ['organizationDepartmentId'] : []),
              'jobTitle',
              'jobCategory',
              'status',
            ],
            order: [['lastName', 'ASC']],
            ...(report.code !== 'RPT-HR-002' ? { limit } : {}),
            transaction,
          });
          if (report.code !== 'RPT-HR-002') return rows.map(reportRow);
          const team = workforceIndicators(rows);
          return [...team.departments, { departmentId: null, total: team.withoutDepartment,
            active: rows.filter(row => row.status === 'ACTIVE' && !row.organizationDepartmentId && row.departmentId == null).length }];
        }
        case 'contracts': {
          if (report.code === 'RPT-CTR-002') {
            const asOf = filters.from ?? businessDate(this.clock());
            const end = addCivilDays(asOf, Math.min(filters.days ?? 30, remainingCivilDays(asOf, '9999-12-31')));
            const until = filters.to && filters.to < end ? filters.to : end;
            const rows = await EmploymentContractModel.findAll({
              where: { ...whereFor(), status: 'ACTIVE', endDate: { [Op.between]: [asOf, until] } },
              attributes: ['id', 'employeeId', 'contractNumber', 'typeCode', 'status', 'startDate', 'endDate'],
              order: [['endDate', 'ASC'], ['id', 'ASC']], limit, transaction,
            });
            return rows.map(row => ({ ...reportRow(row), daysRemaining: remainingCivilDays(asOf, row.endDate!) }));
          }
          const rows = await EmploymentContractModel.findAll({
            where: { ...whereFor('startDate'), ...(report.code === 'RPT-CTR-001' ? { status: 'ACTIVE' } : {}) },
            attributes: [
              'id',
              'employeeId',
              'contractNumber',
              'typeCode',
              'status',
              'startDate',
              'endDate',
              'currency',
            ],
            order: [['startDate', 'DESC']],
            limit,
            transaction,
          });
          return rows.map((r) => reportRow(r));
        }
        case 'attendance': {
          if (report.code === 'RPT-ATT-004') {
            const rows = await AttendanceEntityModel.findAll({
              where: { ...whereFor(), type: 'ABSENCE', ...(filters.status ? { status: filters.status } : { status: { [Op.ne]: 'CANCELLED' } }),
                ...(filters.from ? { periodEnd: { [Op.gte]: filters.from } } : {}),
                ...(filters.to ? { periodStart: { [Op.lte]: filters.to } } : {}) },
              attributes: ['id', 'employeeId', 'periodStart', 'periodEnd', 'status'],
              order: [['periodStart', 'ASC'], ['id', 'ASC']], limit, transaction,
            });
            return rows.map(reportRow);
          }
          const rows = await AttendanceRecordModel.findAll({
            where: whereFor('workDate'),
            attributes: ['id', 'employeeId', 'punchType', 'occurredAt', 'workDate', 'source'],
            order: [['occurredAt', 'DESC']],
            limit,
            transaction,
          });
          return rows.map((r) => reportRow(r));
        }
        case 'leave': {
          const rows = await LeaveRequestModel.findAll({
            where: { ...whereFor('startDate'), ...(report.code === 'RPT-LEV-002' && !filters.status ?
              { status: { [Op.in]: [...APPROVED_LEAVE_STATUSES] } } : {}) },
            attributes: [
              'id',
              'employeeId',
              'leaveType',
              'status',
              'requestedDays',
              'startDate',
              'endDate',
              'submittedAt',
              'decidedAt',
            ],
            order: [['startDate', 'DESC']],
            limit,
            transaction,
          });
          return rows.map((r) => reportRow(r));
        }
        case 'payroll':
          return this.readPayroll(companyId, filters, transaction, report.code);
        case 'payments': {
          const model =
            report.code === 'RPT-PMT-003'
              ? PayrollPaymentReturnModel
              : report.code === 'RPT-PMT-007'
                ? PayrollPaymentTransactionModel
                : PayrollPaymentInstructionModel;
          const rows = await model.findAll({
            where: whereFor('createdAt'),
            ...(model === PayrollPaymentInstructionModel ? { attributes: [
              'id', 'employeeId', 'amount', 'currency', 'paymentType', 'method', 'status', 'createdAt',
            ] } : {}),
            limit,
            order: [['createdAt', 'DESC']],
            transaction,
          });
          return rows.map((r: Model) => {
            const d = reportRow(r);
            delete d.beneficiarySnapshot;
            delete d.accountCiphertext;
            return d;
          });
        }
        case 'loans': {
          const rows = await EmployeeLoanModel.findAll({
            where: whereFor('createdAt'),
            attributes: [
              'id',
              'employeeId',
              'loanNumber',
              'principalAmount',
              'currency',
              'status',
              'disbursedAt',
              'createdAt',
            ],
            limit,
            order: [['createdAt', 'DESC']],
            transaction,
          });
          return rows.map((r) => reportRow(r));
        }
        case 'payslips': {
          const model =
            report.code === 'RPT-PSL-004'
              ? PayslipDeliveryModel
              : report.code === 'RPT-PSL-006'
                ? PayslipPublicationModel
                : PayslipModel;
          const rows = await model.findAll({
            where: whereFor('createdAt'),
            attributes: { exclude: ['data'] },
            limit,
            order: [['createdAt', 'DESC']],
            transaction,
          });
          return rows.map((r: Model) => {
            const d = reportRow(r);
            delete d.data;
            return d;
          });
        }
        default:
          return [];
      }
    });
  }
  private async readPayroll(
    companyId: number,
    filters: ReportFilters,
    transaction?: Transaction,
    reportCode?: string,
  ): Promise<ReportDataRow[]> {
    const periodWhere: Record<string, unknown> = { companyId };
    if (filters.from || filters.to)
      periodWhere.startDate = {
        ...(filters.from ? { [Op.gte]: filters.from } : {}),
        ...(filters.to ? { [Op.lte]: filters.to } : {}),
      };
    const periods = await PayrollPeriodModel.findAll({
      where: periodWhere as WhereOptions,
      attributes: ['id'],
      transaction,
    });
    const periodIds = periods.map((p) => p.id);
    if (!periodIds.length) return [];
    const runs = await PayrollRunModel.findAll({
      where: { companyId, periodId: { [Op.in]: periodIds }, status: 'CLOSED' },
      attributes: ['id'],
      transaction,
    });
    const runIds = runs.map((r) => r.id);
    if (!runIds.length) return [];
    const where: Record<string, unknown> = { companyId, runId: { [Op.in]: runIds } };
    if (filters.employeeId) where.employeeId = filters.employeeId;
    if (filters.departmentId) {
      const employees = await EmployeeModel.findAll({
        where: { companyId, departmentId: filters.departmentId },
        attributes: ['id'],
        transaction,
      });
      const employeeIds = employees.map((employee) => employee.id);
      if (!employeeIds.length) return [];
      if (filters.employeeId && !employeeIds.includes(filters.employeeId)) return [];
      where.employeeId = filters.employeeId ?? { [Op.in]: employeeIds };
    }
    const taxes = reportCode === 'RPT-TAX-001' || reportCode === 'RPT-TAX-003';
    const rows = await PayrollEmployeeResultModel.findAll({
      where: where as WhereOptions,
      attributes: [
        'id',
        'runId',
        'employeeId',
        'grossAmount',
        'deductionsAmount',
        'netAmount',
        'employerCostsAmount',
        'currency',
        ...(taxes ? ['calculationSnapshot'] : []),
      ],
      limit: Math.min(Number(filters.limit || 1000), 5000),
      order: [['runId', 'ASC'], ['employeeId', 'ASC'], ['id', 'ASC']],
      transaction,
    });
    return rows.map(model => {
      const row = reportRow(model);
      if (!taxes) return row;
      const snapshot = row.calculationSnapshot as { legalRuleSetVersion?: string; lines?: { code: string; amount: string }[] } | undefined;
      const amount = (code: string) => Array.isArray(snapshot?.lines)
        ? money(snapshot.lines.filter(line => line.code === code).reduce((total, line) => total + signedCents(line.amount), 0n))
        : null;
      const base = { runId: row.runId, employeeId: row.employeeId, currency: row.currency, legalRuleSetVersion: snapshot?.legalRuleSetVersion ?? null };
      return reportCode === 'RPT-TAX-001' ? { ...base, irt: amount('IRT') }
        : { ...base, employeeInss: amount('INSS_EMPLOYEE'), employerInss: amount('INSS_EMPLOYER') };
    });
  }
}
