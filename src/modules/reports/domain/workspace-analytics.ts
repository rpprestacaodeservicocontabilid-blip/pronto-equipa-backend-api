import { ConflictError } from '../../../shared/errors/app.error';
import { cents, money, signedCents, type validateCalculation } from '../../payroll/domain/payroll-result';
import type { RunStatus } from '../../payroll/domain/payroll';

export const payrollSelections = ['CLOSED', 'CALCULATED_APPROVED_CLOSED'] as const;
export type PayrollSelection = typeof payrollSelections[number];
export const calculatedStates: RunStatus[] = ['READY_FOR_REVIEW', 'SUBMITTED', 'APPROVED', 'CLOSED'];
export const inactiveStates: RunStatus[] = ['ANNULLED', 'CANCELLED', 'REJECTED'];

export function monthRange(month: string) {
  const [year, number] = month.split('-').map(Number);
  return { from: `${month}-01`, to: new Date(Date.UTC(year, number, 0)).toISOString().slice(0, 10) };
}

export function workforceIndicators(rows: Array<{ status: string; departmentId: number | null;
  organizationDepartmentId: string | null }>) {
  const teams = new Map<string | number, { departmentId: string | number; total: number; active: number }>();
  let active = 0;
  let withoutDepartment = 0;
  for (const row of rows) {
    const isActive = Number(row.status === 'ACTIVE');
    active += isActive;
    const departmentId = row.organizationDepartmentId || row.departmentId;
    if (departmentId == null) {
      withoutDepartment += 1;
      continue;
    }
    const team = teams.get(departmentId) ?? { departmentId, total: 0, active: 0 };
    team.total += 1;
    team.active += isActive;
    teams.set(departmentId, team);
  }
  return { active, total: rows.length, departmentsWithTeam: teams.size, withoutDepartment,
    departments: [...teams.values()].sort((a, b) => String(a.departmentId).localeCompare(String(b.departmentId))) };
}

export function countsByStatus(rows: Array<{ status: string }>) {
  const counts: Record<string, number> = Object.create(null);
  for (const row of rows) counts[row.status] = (counts[row.status] ?? 0) + 1;
  return counts;
}

export type SalaryReportLine = ReturnType<typeof validateCalculation>['lines'][number];
export interface SalaryReportRow {
  resultId: string; runId: string; month: string; status: RunStatus; employeeId: string; employeeName?: string;
  costCenterId: string | null; currency: string;
  grossAmount: string; deductionsAmount: string; netAmount: string; employerCostsAmount: string;
  lines: SalaryReportLine[]; payment?: { payable: string; paid: string; balance: string; excess: boolean };
}
export interface WorkspacePayroll {
  month: string | null;
  closedRuns: number;
  pendingRuns: number;
  pendingByStatus: Record<string, number>;
  closed: ReturnType<typeof payrollTotals> | null;
}

export function payrollTotals(rows: SalaryReportRow[]) {
  let gross = 0n, deductions = 0n, net = 0n, employerCosts = 0n, employeeInss = 0n, employerInss = 0n, irt = 0n;
  let payable = 0n, paid = 0n, balance = 0n, closedNet = 0n, paidInExcess = 0;
  const workers = new Set<string>();
  const runs = new Set<string>();
  for (const row of rows) {
    if (row.currency !== 'AOA') throw new ConflictError('O conjunto salarial deve estar em kwanzas.');
    workers.add(row.employeeId);
    runs.add(row.runId);
    gross += cents(row.grossAmount);
    deductions += signedCents(row.deductionsAmount);
    net += cents(row.netAmount);
    employerCosts += cents(row.employerCostsAmount);
    for (const line of row.lines) {
      if (line.type === 'EMPLOYER_COST' && line.code === 'INSS_EMPLOYER') employerInss += cents(line.amount);
      if (line.type === 'DEDUCTION' && line.code === 'INSS_EMPLOYEE') employeeInss += cents(line.amount);
      if (line.type === 'DEDUCTION' && line.code === 'IRT') irt += signedCents(line.amount);
    }
    if (row.status === 'CLOSED') {
      if (!row.payment) throw new ConflictError('Falta a posição de pagamento de uma entrada fechada.');
      closedNet += cents(row.netAmount);
      payable += cents(row.payment.payable);
      paid += signedCents(row.payment.paid);
      balance += signedCents(row.payment.balance);
      paidInExcess += Number(row.payment.excess);
    }
  }
  return { grossAmount: money(gross), deductionsAmount: money(deductions), netAmount: money(net),
    employerCostsAmount: money(employerCosts), personnelCost: money(gross + employerCosts),
    employeeInss: money(employeeInss), employerInss: money(employerInss), irt: money(irt),
    payable: money(payable), paid: money(paid), balance: money(balance), closingBalance: money(closedNet - paid), paidInExcess,
    resultCount: rows.length, workers: workers.size, runs: runs.size, currency: 'AOA' };
}

function groups<T, K>(rows: T[], getKey: (row: T) => K) {
  const grouped = new Map<K, T[]>();
  for (const row of rows) {
    const key = getKey(row);
    const list = grouped.get(key) ?? [];
    list.push(row);
    grouped.set(key, list);
  }
  return grouped;
}

export function annualPayroll(rows: SalaryReportRow[]) {
  const periods = [...groups(rows, row => row.month)].sort(([a], [b]) => a.localeCompare(b)).map(([month, entries]) => ({
    month, ...payrollTotals(entries),
  }));
  const amounts = new Map<string, { month: string; type: string; code: string; total: bigint }>();
  for (const row of rows) {
    for (const line of row.lines) {
      const key = JSON.stringify([row.month, line.type, line.code]);
      const item = amounts.get(key) ?? { month: row.month, type: line.type, code: line.code, total: 0n };
      item.total += signedCents(line.amount);
      amounts.set(key, item);
    }
  }
  const rubrics = [...amounts.values()].sort((a, b) => a.month.localeCompare(b.month) || a.type.localeCompare(b.type) ||
    a.code.localeCompare(b.code)).map(({ total, ...rubric }) => ({ ...rubric, amount: money(total) }));
  return { periods, totals: payrollTotals(rows), rubrics, detail: rows };
}

export function costsByCenter(rows: SalaryReportRow[], names: ReadonlyMap<string, string>) {
  const centers = [...groups(rows, row => row.costCenterId)].map(([id, entries]) => {
    return { centerId: id, name: id === null ? 'Sem centro histórico' : names.get(id) ?? id,
      ...centerCostTotals(entries) };
  });
  return centers.sort((left, right) => Number(left.centerId === null) - Number(right.centerId === null) ||
    left.name.localeCompare(right.name, 'pt-AO'));
}

export function centerCostTotals(rows: SalaryReportRow[]) {
  let gross = 0n, expense = 0n, employerInss = 0n;
  const workers = new Set<string>();
  for (const row of rows) {
    workers.add(row.employeeId);
    gross += cents(row.grossAmount);
    expense += cents(row.employerCostsAmount);
    for (const line of row.lines) {
      if (line.type === 'EMPLOYER_COST' && line.code === 'INSS_EMPLOYER') employerInss += cents(line.amount);
    }
  }
  return { workers: workers.size, grossAmount: money(gross), employerInss: money(employerInss), personnelCost: money(gross + expense) };
}
