import { ConflictError } from '../../../shared/errors/app.error';
import { recurringAllowanceCodes } from '../../salary-structure/domain/recurring-allowance';
import { AO_2026_ENGINE, calculateAo2026Statutory, monthlyCode } from '../../payroll-engine/domain/rules/ao-2026';
import { Money } from '../../payroll-engine/domain/value-objects/money.vo';
import type { PayrollEngineResult } from '../../payroll-engine/domain/contracts/payroll-engine.contract';
import { cents, hash, money, signedCents, validateCalculation } from './payroll-result';

export const payrollEarningRubrics = [...recurringAllowanceCodes, 'OVERTIME'] as const;
export const fiscalText = (value: unknown) => typeof value === 'string' ? value.trim() : '';

export interface PayrollFiscalIdentity {
  companyNif: string;
  nif: string;
  inss: string;
  province: string;
  municipality: string;
}

export function irtWorkLocation(terms: unknown, companyLocation: unknown) {
  const workLocation = (terms as { workLocation?: unknown } | undefined)?.workLocation;
  const location = (workLocation ?? companyLocation) as { province?: string; municipality?: string } | null | undefined;
  return { province: fiscalText(location?.province), municipality: fiscalText(location?.municipality) };
}

export interface MonthlyPayrollEntry<Fiscal extends PayrollFiscalIdentity | undefined = PayrollFiscalIdentity> {
  runId: string;
  employeeId: string;
  name: string;
  admissionDate?: string;
  fiscal: Fiscal;
  payrollRegime: unknown;
  originalBase: string;
  calculation: ReturnType<typeof validateCalculation>;
}

export function reconcileMonthlyPayroll<Fiscal extends PayrollFiscalIdentity | undefined>(entries: MonthlyPayrollEntry<Fiscal>[]) {
  const employees = new Map<string, MonthlyPayrollEntry<Fiscal>[]>();
  for (const entry of entries) {
    const group = employees.get(entry.employeeId) ?? [];
    group.push(entry);
    employees.set(entry.employeeId, group);
  }
  return [...employees.entries()].map(([employeeId, group]) => {
    const first = group[0];
    const latest = group[group.length - 1];
    const fiscal = group.find(entry => entry.fiscal)?.fiscal;
    const fail = (detail: string): never => { throw new ConflictError(`Trabalhador ${employeeId}. ${detail}`); };
    const earnings = new Map<string, bigint>();
    const previousRuns: string[] = [];
    let gross = 0n, employeeInss = 0n, employerInss = 0n, irt = 0n, originalBase = 0n, baseCut = 0n;
    for (const entry of group) {
      const result = entry.calculation;
      const monthly = result.monthly as PayrollEngineResult['monthly'];
      if ((entry.fiscal && fiscal && (entry.fiscal.companyNif !== fiscal.companyNif || entry.fiscal.nif !== fiscal.nif ||
          entry.fiscal.inss !== fiscal.inss)) || entry.payrollRegime !== first.payrollRegime)
        fail('O NIF, o INSS ou o regime difere entre as memórias mensais.');
      if (!monthly || result.engineVersion !== AO_2026_ENGINE || result.currency !== 'AOA' ||
          monthly.regime !== entry.payrollRegime || !['GENERAL', 'RETIRED'].includes(monthly.regime))
        throw new ConflictError(`Trabalhador ${employeeId}. Memória salarial mensal incompatível.`);
      if (previousRuns.includes(entry.runId) || hash(monthly.opening?.runIds ?? []) !== hash(previousRuns) ||
          (previousRuns.length === 0 && monthly.opening) || result.legalRuleSetVersion !== first.calculation.legalRuleSetVersion)
        fail('A sequência do processamento e dos complementos mensais não reconcilia.');
      const lines = result.lines;
      const sumLine = (type: string, code: string) => lines.filter(line => line.type === type && line.code === code)
        .reduce((total, line) => total + signedCents(line.amount), 0n);
      const effectiveBase = sumLine('EARNING', 'BASE_SALARY');
      const steps = (result.calculationTrace as PayrollEngineResult['trace'] | undefined)?.steps;
      if (!Array.isArray(steps)) fail('Falta a memória do desconto de faltas.');
      const cut = (steps ?? []).filter(step => step.code === 'ABSENCE_BASE')
        .reduce((total, step) => total + cents(fiscalText(step.amount)), 0n);
      if (previousRuns.length ? effectiveBase !== 0n || cut !== 0n : effectiveBase + cut !== cents(entry.originalBase))
        fail('A base salarial e o desconto por faltas não reconciliam.');
      originalBase += effectiveBase + cut;
      baseCut += cut;
      for (const line of lines.filter(item => item.type === 'EARNING')) {
        const code = monthlyCode(line.code);
        const amount = cents(line.amount);
        if (amount === 0n) continue;
        if (code !== 'BASE_SALARY' && !payrollEarningRubrics.some(rubric => rubric === code))
          fail(`A rubrica ${code} não tem correspondência na memória salarial.`);
        earnings.set(code, (earnings.get(code) ?? 0n) + amount);
      }
      gross += cents(result.grossAmount);
      employeeInss += sumLine('DEDUCTION', 'INSS_EMPLOYEE');
      employerInss += sumLine('EMPLOYER_COST', 'INSS_EMPLOYER');
      irt += sumLine('DEDUCTION', 'IRT');
      const statutory = calculateAo2026Statutory([...earnings].map(([code, value]) =>
        ({ code, amount: Money.parse(money(value)) })), monthly.regime);
      if (gross !== cents(monthly.gross) || employeeInss !== cents(monthly.inssEmployee) ||
          employerInss !== cents(monthly.inssEmployer) || irt !== cents(monthly.irt) ||
          statutory.contribution.base.toString() !== monthly.inssBase ||
          statutory.tax.base.toString() !== monthly.irtSubject || statutory.tax.taxable.toString() !== monthly.irtBase ||
          statutory.contribution.employee.toString() !== monthly.inssEmployee ||
          statutory.contribution.employer.toString() !== monthly.inssEmployer || statutory.tax.tax.toString() !== monthly.irt)
        fail('As rubricas, contribuições ou incrementos de IRT não conciliam com a memória mensal.');
      previousRuns.push(entry.runId);
    }
    const last = latest.calculation.monthly as NonNullable<PayrollEngineResult['monthly']>;
    return { employeeId, name: latest.name, admissionDate: latest.admissionDate, fiscal: latest.fiscal, regime: last.regime,
      earnings, originalBase, baseCut, gross, employeeInss, employerInss, irt,
      irtSubject: last.irtSubject, irtBase: last.irtBase, inssBase: last.inssBase };
  }).sort((left, right) => left.name.localeCompare(right.name, 'pt-AO') ||
    (left.fiscal?.nif ?? '').localeCompare(right.fiscal?.nif ?? ''));
}
