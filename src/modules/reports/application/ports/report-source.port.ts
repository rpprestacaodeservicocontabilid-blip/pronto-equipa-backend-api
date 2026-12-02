import { RecordStorePort } from '../../../../shared/application/ports/record-store.port';
import { ReportDefinition } from '../../domain/report-catalog';
import { ReportFilters } from '../dto/report-filters';
import type { workforceIndicators, WorkspacePayroll } from '../../domain/workspace-analytics';
export interface ReportRecordView {
  id: string;
  companyId: number;
  recordType: string;
  status: string;
  ownerUserId: number | null;
  code: string | null;
  payload: Record<string, unknown>;
  createdAt: Date;
  updatedAt: Date;
}
export type ReportStorePort = RecordStorePort<ReportRecordView>;
export type ReportDataRow = Record<string, unknown>;
export interface ReportSourcePort {
  dashboardData(
    companyId: number,
    filters: ReportFilters,
    includePayroll?: boolean,
  ): Promise<{ active: number; employees: number; payroll: ReportDataRow[];
    workforce?: ReturnType<typeof workforceIndicators>;
    attendance?: { month: string; from: string; to: string; absenceRecords: number; workersOnVacation: number;
      absencesByStatus: Record<string, number>; vacationRequestsByStatus: Record<string, number> };
    workspacePayroll?: WorkspacePayroll;
  }>;
  companyName?(companyId: number): Promise<string>;
  readSource(
    companyId: number,
    report: ReportDefinition,
    filters: ReportFilters,
  ): Promise<ReportDataRow[]>;
}
export interface ReportRendererPort {
  pdf(table: string[][]): Buffer;
  xlsx(table: string[][]): Buffer;
}
