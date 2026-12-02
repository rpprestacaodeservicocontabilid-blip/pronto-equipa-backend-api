export interface PayslipDocumentStorage {
  put(companyId: number, payslipId: string, bytes: Buffer): Promise<string>;
  read(key: string): Promise<Buffer>;
  remove(key: string): Promise<void>;
}
import type { PayslipSnapshot } from '../../domain/payslips.contracts';

export type RenderSnapshot = Omit<PayslipSnapshot, 'tenantId' | 'employeeId' | 'payrollRunId' | 'payrollResultId' |
  'payrollSnapshotHash' | 'engineVersion' | 'legalRuleSetVersion' | 'employerCosts' | 'earnings' | 'deductions'> & {
  earnings: Array<{ code: string; description: string; amount: string }>;
  deductions: Array<{ code: string; description: string; amount: string }>;
  payslipNumber: string;
  issuedAt: string;
  verificationCode: string;
  copyLabel?: string;
  template: Record<string, unknown>;
};
export interface PayslipRendererPort {
  render(snapshot: RenderSnapshot): Buffer;
}
export interface PayslipReportRendererPort {
  pdf(rows: string[][]): Buffer;
  xlsx(rows: string[][]): Buffer;
}
