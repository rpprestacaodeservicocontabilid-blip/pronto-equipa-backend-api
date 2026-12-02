import type { LossTerms } from '../../../attendance/domain/absence';
import type { PayrollEngineInput, RoundingMode } from '../contracts/payroll-engine.contract';
import { PayrollEngineError } from '../errors/payroll-engine.error';
import { Money } from '../value-objects/money.vo';

export interface PayrollAbsencePlan {
  signature: string;
  month: string;
  minutes: number;
  terms: LossTerms | null;
  carriedBaseCut?: string;
  alreadyApplied?: boolean;
}

const fail = (message: string) => new PayrollEngineError(message, 'INVALID_ABSENCE_PLAN');
const scale = 10_000n;

/** Quantiza directamente a fracção exacta em cêntimos. */
function quantize(amount: Money, multiplier: bigint, divisor: bigint, mode: RoundingMode) {
  const numerator = amount.micros * multiplier;
  const denominator = divisor * scale;
  const whole = numerator / denominator;
  const remainder = numerator % denominator;
  const tie = remainder * 2n === denominator;
  const increment = mode === 'UP' ? remainder > 0n : mode === 'DOWN' ? false :
    remainder * 2n > denominator || (tie && (mode === 'HALF_UP' || whole % 2n === 1n));
  return Money.fromMicros((whole + (increment ? 1n : 0n)) * scale);
}

function componentCodes(
  segments: PayrollEngineInput['segments'],
  explicit: string | undefined,
  defaults: readonly string[],
) {
  const codes = new Set(segments.flatMap(segment => segment.components)
    .filter(item => item.kind === 'EARNING')
    .map(item => item.code)
    .filter(code => (explicit ? [explicit] : defaults).includes(code.toUpperCase())));
  if (explicit && codes.size === 0) throw fail('A rubrica de subsídio indicada na conferência não está na ficha.');
  if (codes.size > 1 || [...codes].includes('BASE_SALARY')) throw fail('Identifique uma rubrica distinta por subsídio.');
  return [...codes][0];
}

export function calculateAbsenceCuts(
  plan: PayrollAbsencePlan,
  segments: PayrollEngineInput['segments'],
  mode: RoundingMode,
) {
  const { terms, minutes } = plan;
  if (!/^[a-f0-9]{64}$/.test(plan.signature) || !Number.isSafeInteger(minutes) || minutes < 0)
    throw fail('Plano mensal de faltas inválido.');
  if (minutes === 0) return [];
  if (!/^2026-(0[1-9]|1[0-2])$/.test(plan.month))
    throw fail('O desconto de faltas está limitado a um mês de 2026.');
  if (!terms || !Number.isInteger(terms.weeklyMinutes) || terms.weeklyMinutes < 1 || terms.weeklyMinutes > 3240 ||
      !Number.isInteger(terms.dailyMinutes) || terms.dailyMinutes < 1 || terms.dailyMinutes > 1440 ||
      terms.dailyMinutes > terms.weeklyMinutes)
    throw fail('O plano contém horário confirmado inválido.');
  const bases = new Set(segments.map(segment => Money.parse(segment.baseSalary).micros));
  if (bases.size !== 1) throw fail('As bases salariais incompatíveis exigem segmentação.');
  const base = Money.fromMicros([...bases][0]);
  const absence = BigInt(minutes);
  const divisor = 52n * BigInt(terms.weeklyMinutes);
  if (absence * 12n > divisor && base.micros > 0n) throw fail('O desconto excede o salário base.');
  if (plan.carriedBaseCut !== undefined) Money.validateInput(plan.carriedBaseCut, 'Desconto anterior');
  const baseCut = plan.carriedBaseCut === undefined
    ? quantize(base, 12n * absence, divisor, mode) : Money.parse(plan.carriedBaseCut);
  if (baseCut.compare(base) > 0) throw fail('O desconto excede o salário base.');
  const cuts = [{ step: 'ABSENCE_BASE', code: 'BASE_SALARY', amount: baseCut,
    formula: plan.carriedBaseCut === undefined ? `B × 12 × ${minutes} / (52 × ${terms.weeklyMinutes})` :
      'Desconto congelado do processamento original para cálculo da diferença.' }];

  const mealCode = componentCodes(segments, terms.mealComponentCode?.toUpperCase(),
    ['MEAL', 'FOOD', 'MEAL_ALLOWANCE', 'FOOD_ALLOWANCE', 'ALIMENTACAO', 'SUBSIDIO_ALIMENTACAO']);
  const transportCode = componentCodes(segments, terms.transportComponentCode?.toUpperCase(),
    ['TRANSPORT', 'TRANSPORT_ALLOWANCE', 'TRANSPORTE', 'SUBSIDIO_TRANSPORTE']);
  if (mealCode && mealCode === transportCode) throw fail('Alimentação e transporte exigem rubricas distintas.');
  for (const [label, code, policy] of [
    ['MEAL', mealCode, terms.mealPolicy], ['TRANSPORT', transportCode, terms.transportPolicy],
  ] as const) {
    if (!code) continue;
    const values = segments.map(segment => segment.components.find(item => item.kind === 'EARNING' && item.code === code));
    if (values.every(item => !item || Money.parse(item.amount).isZero())) continue;
    if (policy === 'FIXED') continue;
    if (policy !== 'ATTENDANCE') throw fail('Confirme a política do subsídio antes de processar.');
    if (plan.carriedBaseCut !== undefined) throw fail('O complemento com subsídio por presença exige reconciliação.');
    if (!Number.isInteger(terms.workingDays) || terms.workingDays! < 1 || terms.workingDays! > 31)
      throw fail('Confirme os dias úteis da ficha para os subsídios por presença.');
    const daysDivisor = BigInt(terms.workingDays!) * BigInt(terms.dailyMinutes);
    if (absence > daysDivisor) throw fail('Os dias equivalentes da falta excedem os dias úteis da ficha.');
    if (values.some(item => !item || (item.frequency ?? 'MONTHLY') !== 'MONTHLY'))
      throw fail('O subsídio por presença exige uma rubrica mensal uniforme.');
    if (segments.some(segment => segment.components.filter(item => item.kind === 'EARNING' && item.code === code).length > 1))
      throw fail('O subsídio por presença exige uma única rubrica em cada segmento.');
    const amounts = new Set(values.map(item => Money.parse(item!.amount).micros));
    if (amounts.size !== 1) throw fail('Os valores do subsídio exigem segmentação.');
    cuts.push({ step: `ABSENCE_${label}`, code, amount: quantize(Money.fromMicros([...amounts][0]), absence, daysDivisor, mode),
      formula: `Q × ${minutes} / (${terms.dailyMinutes} × ${terms.workingDays})` });
  }
  return cuts;
}
