import type { Transaction } from 'sequelize';
import { withTenantTransaction } from '../../../../shared/infrastructure/persistence/sequelize-tenant-transaction';
import { NotFoundError } from '../../../../shared/errors/app.error';
import { OrganizationRecordModel } from '../../../organization/infrastructure/persistence/models/organization-record.model';
import { CompanyModel } from '../../../tenancy/infrastructure/persistence/models/company.model';
import { annualPayroll, centerCostTotals, costsByCenter, type PayrollSelection } from '../../domain/workspace-analytics';
import { SequelizeSalaryAnalytics } from './sequelize-salary-analytics';

type Period = { from: string; to: string };

export class SequelizeWorkspaceReports {
  private readonly salary = new SequelizeSalaryAnalytics();

  annual(companyId: number, year: string, selection: PayrollSelection) {
    const period = { from: `${year}-01-01`, to: `${year}-12-31` };
    return this.withResults(companyId, period, selection, true, async ({ rows, transaction: _transaction, ...context }) => ({
      kind: 'ANNUAL' as const, ...context, year, ...annualPayroll(rows),
    }));
  }

  centers(companyId: number, period: Period, selection: PayrollSelection) {
    return this.withResults(companyId, period, selection, false, async ({ rows, transaction, ...context }) => {
      const ids = [...new Set(rows.flatMap(row => row.costCenterId ? [row.costCenterId] : []))];
      const centers = ids.length ? await OrganizationRecordModel.findAll({
        where: { companyId, type: 'COST_CENTER', id: ids }, attributes: ['id', 'name'], transaction,
      }) : [];
      return { kind: 'COST_CENTERS' as const, ...context,
        centers: costsByCenter(rows, new Map(centers.map(center => [center.id, center.name]))),
        totals: centerCostTotals(rows) };
    });
  }

  private withResults<T>(companyId: number, period: Period, selection: PayrollSelection, includePayments: boolean,
    read: (context: {
      company: { id: number; name: string }; period: Period; selection: PayrollSelection;
      unit: string; rows: Awaited<ReturnType<SequelizeSalaryAnalytics['detail']>>;
      transaction: Transaction;
    }) => Promise<T>) {
    return withTenantTransaction(companyId, async transaction => {
      const company = await CompanyModel.findByPk(companyId, { attributes: ['id', 'name'], transaction });
      if (!company) throw new NotFoundError('Empresa');
      const rows = await this.salary.detail(companyId, period, selection, transaction, includePayments);
      return read({ company: { id: company.id, name: company.name }, period, selection, unit: 'AOA', rows, transaction });
    });
  }
}

export type WorkspaceReport = Awaited<ReturnType<SequelizeWorkspaceReports['annual'] | SequelizeWorkspaceReports['centers']>>;
