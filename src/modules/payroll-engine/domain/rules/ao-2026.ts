import { canonicalAllowance, recurringAllowanceCodes } from '../../../salary-structure/domain/recurring-allowance';
import { PayrollEngineError } from '../errors/payroll-engine.error';
import { Money, sumMoney } from '../value-objects/money.vo';
import type { PayrollEngineInput } from '../contracts/payroll-engine.contract';

export const AO_2026_ENGINE = 'ao-2026-trunc-rubrics-v7';
export const payrollRegimes = ['GENERAL', 'RETIRED', 'SPECIAL'] as const;
export type PayrollRegime = typeof payrollRegimes[number];
const supported = new Set<string>(['BASE_SALARY', ...recurringAllowanceCodes, 'OVERTIME', 'TERMINATION']);
export const monthlyCode = (code: string) => {
  const normalized = canonicalAllowance(code);
  if (['HORAS_EXTRAS', 'HORA_EXTRA', 'HORAS_EXTRAORDINARIAS'].includes(normalized)) return 'OVERTIME';
  if (['RESCISAO', 'CESSACAO'].includes(normalized)) return 'TERMINATION';
  return normalized;
};
export function assertMonthlyRubric(code: string, amount: string, evidence?: string) {
  const rubric = monthlyCode(code);
  Money.validateInput(amount, rubric);
  if (!supported.has(rubric))
    throw new PayrollEngineError(`Rubrica mensal desconhecida: ${code}.`, 'UNKNOWN_MONTHLY_RUBRIC');
  if (Money.parse(amount).isZero()) return;
  if (rubric === 'TERMINATION')
    throw new PayrollEngineError('A rescisão deve ser apurada no fluxo de cessação.', 'MONTHLY_TERMINATION_BLOCKED');
  if (['OVERTIME', 'OTHER_SUBJECT'].includes(rubric) && (evidence?.trim().length ?? 0) < 10)
    throw new PayrollEngineError('A rubrica exige memória ou qualificação com pelo menos 10 caracteres.', 'MONTHLY_RUBRIC_EVIDENCE_REQUIRED');
}

// Limite superior inclusivo, parcela fixa, taxa sobre o excesso e ponto de excesso.
const bands = [
  ['150000', '0', '0', '0'], ['200000', '12500', '0.16', '150000'],
  ['300000', '31250', '0.18', '200000'], ['500000', '49250', '0.19', '300000'],
  ['1000000', '87250', '0.20', '500000'], ['1500000', '187250', '0.21', '1000000'],
  ['2000000', '292250', '0.22', '1500000'], ['2500000', '402250', '0.23', '2000000'],
  ['5000000', '517250', '0.24', '2500000'], ['10000000', '1117250', '0.245', '5000000'],
  [null, '2342250', '0.25', '10000000'],
] as const;

export const ao2026Brackets = bands.map(([to, fixedAmount, rate, excessFrom], index) => ({
  from: index ? bands[index - 1][0]! : '0', to, fixedAmount, rate, excessFrom,
}));

export const ao2026Definition = {
  payrollProfile: AO_2026_ENGINE,
  roundingPolicy: { mode: 'HALF_UP', scale: 2 },
  laborRules: { prorationBasis: 'CALENDAR_DAYS' },
  socialSecurityRules: { employeeRate: '0.03', employerRate: '0.08' },
  incomeTaxRules: { calculation: 'MARGINAL', socialSecurityDeductible: true, brackets: ao2026Brackets },
  deductionRules: { allowPartial: false },
  compatibility: { engineVersions: [AO_2026_ENGINE] },
} as const;

export function monthlyLineIds(input: PayrollEngineInput) {
  return [...input.segments.flatMap(segment => segment.components.map(row => row.sourceReference)),
    ...(input.deductions ?? []).map(row => row.sourceReference),
    ...(input.christmas ? [`christmas:${input.christmas.id}`] : []),
    ...(!input.monthlyOpening ? [input.baseReference ?? 'base-salary'] : [])];
}

export function calculateAo2026Statutory(
  earnings: Array<{ code: string; amount: Money }>, regime: PayrollRegime,
) {
  const totals = new Map<string, Money>();
  for (const { code, amount } of earnings) {
    const rubric = monthlyCode(code);
    if (!supported.has(rubric))
      throw new PayrollEngineError(`Rubrica mensal desconhecida: ${code}.`, 'UNKNOWN_MONTHLY_RUBRIC');
    totals.set(rubric, (totals.get(rubric) ?? Money.zero()).add(amount));
  }
  const amounts = [...totals];
  const base = sumMoney(amounts.filter(([code]) => code !== 'VACATION').map(([, amount]) => amount));
  const exemption = Money.parse('30000');
  const subject = sumMoney(amounts.map(([code, amount]) =>
    ['MEAL', 'TRANSPORT'].includes(code) ? amount.subtract(exemption).max(Money.zero()) : amount));
  return calculateAo2026FromBases(base, subject, regime);
}

export function calculateAo2026FromBases(base: Money, subject: Money, regime: PayrollRegime) {
  if (regime !== 'GENERAL' && regime !== 'RETIRED')
    throw new PayrollEngineError('Regime contributivo especial ou desconhecido exige tratamento próprio.', 'UNSUPPORTED_PAYROLL_REGIME');
  const employeeRate = regime === 'RETIRED' ? '0.08' : '0.03';
  const employee = base.multiplyRate(employeeRate).round('DOWN');
  const employer = base.multiplyRate('0.08').round('DOWN');
  const taxable = subject.subtract(employee).max(Money.zero());
  const [, fixed, rate, excess] = bands.find(([upper]) => !upper || taxable.compare(Money.parse(upper)) <= 0)!;
  const tax = Money.parse(fixed).add(taxable.subtract(Money.parse(excess)).max(Money.zero()).multiplyRate(rate).round('DOWN'));
  return { contribution: { base, employee, employer }, tax: { base: subject, taxable, tax }, employeeRate };
}
