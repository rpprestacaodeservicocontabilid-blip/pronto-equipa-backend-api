import {
  annualPayroll, costsByCenter, monthRange, payrollTotals, workforceIndicators, type SalaryReportRow,
} from '../../modules/reports/domain/workspace-analytics';
import { validateReportPeriod } from '../../modules/reports/domain/report-period-filters';
import { REPORT_CATALOG } from '../../modules/reports/domain/report-catalog';

const line = (code: string, type: SalaryReportRow['lines'][number]['type'], amount: string) =>
  ({ code, type, amount, sourceReference: code });
const row: SalaryReportRow = {
  resultId: 'r1', employeeId: 'w1', runId: 'run1', month: '2026-01', status: 'CLOSED', currency: 'AOA',
  costCenterId: 'historical', grossAmount: '100.00', deductionsAmount: '12.00', netAmount: '88.00', employerCostsAmount: '8.00',
  lines: [line('BASE_SALARY', 'EARNING', '100.00'), line('INSS_EMPLOYEE', 'DEDUCTION', '3.00'),
    line('IRT', 'DEDUCTION', '9.00'), line('INSS_EMPLOYER', 'EMPLOYER_COST', '8.00')],
  payment: { payable: '88.00', paid: '50.00', balance: '38.00', excess: false },
};

describe('painel e relatórios de gestão', () => {
  test('separa activos, pessoas sem departamento e identificadores distintos', () => {
    expect(workforceIndicators([
      { status: 'ACTIVE', departmentId: 4, organizationDepartmentId: null },
      { status: 'SUSPENDED', departmentId: 4, organizationDepartmentId: null },
      { status: 'ACTIVE', departmentId: 4, organizationDepartmentId: 'department-1' },
      { status: 'ACTIVE', departmentId: null, organizationDepartmentId: null },
    ])).toMatchObject({ total: 4, active: 3, departmentsWithTeam: 2, withoutDepartment: 1 });
    expect(monthRange('2024-02')).toEqual({ from: '2024-02-01', to: '2024-02-29' });
  });

  test('soma incrementos assinados e distingue entradas, processos e trabalhadores', () => {
    const complement: SalaryReportRow = { ...row, resultId: 'r2', runId: 'run2', status: 'APPROVED', payment: undefined,
      grossAmount: '20.00', deductionsAmount: '-1.00', netAmount: '21.00', employerCostsAmount: '1.60',
      lines: [line('BONUS', 'EARNING', '20.00'), line('IRT', 'DEDUCTION', '-1.00'), line('INSS_EMPLOYER', 'EMPLOYER_COST', '1.60')] };
    const data = annualPayroll([row, complement, { ...row, month: '2026-02', costCenterId: null, resultId: 'r3', runId: 'run3' }]);
    expect(data.totals).toMatchObject({ workers: 1, runs: 3, resultCount: 3, paid: '100.00', irt: '17.00',
      grossAmount: '220.00', netAmount: '197.00', personnelCost: '237.60' });
    expect(data.periods[0]).toMatchObject({ month: '2026-01', workers: 1, runs: 2, paid: '50.00', employeeInss: '3.00' });
    expect(data.rubrics).toContainEqual({ month: '2026-01', type: 'DEDUCTION', code: 'IRT', amount: '8.00' });
    expect(() => payrollTotals([{ ...row, payment: undefined }])).toThrow(/posição de pagamento/);
  });

  test('preserva o saldo de fecho quando o líquido a pagar tem ajustes', () => {
    const payment = { payable: '80.00', paid: '50.00', balance: '30.00', excess: false };
    const unclosed: SalaryReportRow = { ...row, runId: 'run2', status: 'APPROVED', payment: undefined };
    expect(payrollTotals([{ ...row, payment }, unclosed])).toMatchObject({
      netAmount: '176.00', paid: '50.00', closingBalance: '38.00', balance: '30.00',
    });
  });
  test('agrupa por centro de origem e mantém o grupo sem histórico', () => {
    const rows = [row, { ...row, resultId: 'r2', runId: 'run2' },
      { ...row, employeeId: 'w2', resultId: 'r3', costCenterId: null }].map(entry => ({ ...entry, payment: undefined }));
    expect(costsByCenter(rows, new Map([['historical', 'Centro original']])))
      .toEqual([
        { centerId: 'historical', name: 'Centro original', workers: 1, grossAmount: '200.00', employerInss: '16.00', personnelCost: '216.00' },
        { centerId: null, name: 'Sem centro histórico', workers: 1, grossAmount: '100.00', employerInss: '8.00', personnelCost: '108.00' },
      ]);
  });

  test('valida calendário, ordenação, estados e prazo de contratos', () => {
    const expiring = REPORT_CATALOG.find(report => report.code === 'RPT-CTR-002')!;
    expect(() => validateReportPeriod({ from: '2026-02-29' }, expiring)).toThrow(/datas válidas/);
    expect(() => validateReportPeriod({ from: '2026-03-01', to: '2026-02-28' }, expiring)).toThrow(/datas válidas/);
    expect(() => validateReportPeriod({ days: 365, status: 'ACTIVE' }, expiring)).not.toThrow();
    expect(() => validateReportPeriod({ days: 366 }, expiring)).toThrow(/365/);
    expect(() => validateReportPeriod({ days: 2.5 }, expiring)).toThrow(/inteiro/);
    expect(() => validateReportPeriod({ status: 'TERMINATED' }, expiring)).toThrow(/Estado inválido/);
  });
});
