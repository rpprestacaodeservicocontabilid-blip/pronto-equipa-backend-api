import { validateCalculation } from './payroll-result';

export interface PayrollDocument {
  resultId: string;
  runId: string;
  employeeId: string;
  employer: { name: string; taxId: string; address: string | null };
  employee: { fullName: string; employeeCode: string; taxId: string; socialSecurityNumber: string;
    department: string | null; jobTitle: string | null };
  period: { startDate: string; endDate: string };
  calculation: ReturnType<typeof validateCalculation>;
  payrollSnapshotHash: string;
  legacyLoanMovements: Array<{ id: string; amount: string }>;
  loanAdjustment: string;
  deductions: string;
  net: string;
  paid: string;
  balance: string;
  excess: boolean;
}
