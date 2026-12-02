import { z } from 'zod';
import { ConflictError, ValidationError } from '../../../shared/errors/app.error';
import { calculateAo2026FromBases } from '../../payroll-engine/domain/rules/ao-2026';
import { Money } from '../../payroll-engine/domain/value-objects/money.vo';
import type { reconcileMonthlyPayroll } from '../../payroll/domain/monthly-payroll-export';
import { cents, money } from '../../payroll/domain/payroll-result';
import { allowanceAmountPattern } from '../../salary-structure/domain/recurring-allowance';
import type { calculateGrossCessation } from './gross-cessation';

export const CESSATION_FISCAL_VERSION = 1;
const evidenceText = z.string().trim().min(1).max(2000);
const amount = z.string().regex(allowanceAmountPattern, 'Indique um montante com até duas casas decimais.');
export const netCessationInput = z.object({
  month: z.string().regex(/^2026-(0[1-9]|1[0-2])$/, 'Indique uma competência de 2026.'),
  taxTreatment: z.literal('NORMAL_GROUP_A'),
  regime: z.enum(['GENERAL', 'RETIRED']),
  confirmations: z.object({
    period: z.literal(true), nature: z.literal(true), completePriorHistory: z.literal(true),
    noDuplicateCredits: z.literal(true),
  }).strict(),
  excludedCases: z.object({
    personalExemption: z.literal(false), specialTaxDecision: z.literal(false), garnishment: z.literal(false),
    previouslyDeclaredWages: z.literal(false), splitCompetences: z.literal(false),
  }).strict(),
  unpaidWagesEvidence: evidenceText.optional(),
  otherCredits: z.discriminatedUnion('type', [
    z.object({ type: z.literal('NONE') }).strict(),
    z.object({ type: z.literal('REMUNERATION') }).strict(),
    z.object({ type: z.literal('DOCUMENTED_TRAVEL_REIMBURSEMENT'), evidence: evidenceText.min(10) }).strict(),
  ]),
  otherDeductions: z.object({ amount, authorization: evidenceText.optional() }).strict(),
}).strict();

export type NetCessationInput = z.infer<typeof netCessationInput>;
type GrossResult = ReturnType<typeof calculateGrossCessation>;
type Prior = Pick<ReturnType<typeof reconcileMonthlyPayroll>[number],
  'gross' | 'inssBase' | 'irtSubject' | 'regime' | 'employeeInss' | 'employerInss' | 'irt' | 'irtBase'>;

function statutory(inssBase: bigint, irtSubject: bigint, regime: NetCessationInput['regime']) {
  const result = calculateAo2026FromBases(Money.parse(money(inssBase)), Money.parse(money(irtSubject)), regime);
  return {
    inssBase: result.contribution.base.toString(), irtSubject: result.tax.base.toString(),
    irtBase: result.tax.taxable.toString(), inssEmployee: result.contribution.employee.toString(),
    inssEmployer: result.contribution.employer.toString(), irt: result.tax.tax.toString(),
  };
}

export function calculateNetCessation(gross: GrossResult, input: NetCessationInput, prior?: Prior) {
  const otherCredits = cents(gross.otherCredits);
  if ((otherCredits === 0n) !== (input.otherCredits.type === 'NONE'))
    throw new ValidationError('Classifique os outros créditos quando o valor é positivo.');
  if (cents(gross.unpaidGrossWages) > 0n && !input.unpaidWagesEvidence)
    throw new ValidationError('Identifique a origem dos salários vencidos e a conciliação com os valores já declarados.');

  const items = [
    { code: 'COMPENSATION', amount: gross.compensation, inss: true, irt: true },
    { code: 'UNUSED_VACATION', amount: gross.unusedVacation, inss: true, irt: true },
    { code: 'VACATION_GRATUITY', amount: gross.vacationGratuity.due, inss: false, irt: true },
    { code: 'CHRISTMAS_GRATUITY', amount: gross.christmasGratuity.due, inss: true, irt: true },
    { code: 'WAGES', amount: gross.unpaidGrossWages, inss: true, irt: true },
    { code: 'NOTICE', amount: gross.noticeToWorker, inss: true, irt: true },
    { code: 'OTHER_CREDITS', amount: gross.otherCredits, inss: input.otherCredits.type === 'REMUNERATION',
      irt: input.otherCredits.type === 'REMUNERATION' },
  ];
  const total = cents(gross.grossTotal);
  const sum = (predicate: (item: typeof items[number]) => boolean) =>
    items.filter(predicate).reduce((value, item) => value + cents(item.amount), 0n);
  if (sum(() => true) !== total) throw new ConflictError('As parcelas não conciliam com o total da memória bruta.');
  const newInss = sum(item => item.inss);
  const newIrt = sum(item => item.irt);
  const priorInss = cents(prior?.inssBase ?? '0.00');
  const priorIrt = cents(prior?.irtSubject ?? '0.00');
  const previous = statutory(priorInss, priorIrt, input.regime);
  if (prior && (prior.regime !== input.regime || cents(previous.inssEmployee) !== prior.employeeInss ||
      cents(previous.inssEmployer) !== prior.employerInss || cents(previous.irt) !== prior.irt ||
      cents(previous.irtBase) !== cents(prior.irtBase)))
    throw new ConflictError('O regime ou as retenções anteriores divergem da regra seleccionada.');

  const monthly = statutory(priorInss + newInss, priorIrt + newIrt, input.regime);
  const employee = cents(monthly.inssEmployee) - cents(previous.inssEmployee);
  const employer = cents(monthly.inssEmployer) - cents(previous.inssEmployer);
  const irt = cents(monthly.irt) - cents(previous.irt);
  const afterTax = total - employee - irt;
  if (afterTax < 0n) throw new ConflictError('O líquido após INSS e IRT é negativo.');
  const otherDeductions = cents(input.otherDeductions.amount);
  const deductionLimit = afterTax / 4n;
  if (otherDeductions > 0n && !input.otherDeductions.authorization)
    throw new ValidationError('Indique o fundamento e a autorização dos outros descontos.');
  if (otherDeductions > deductionLimit)
    throw new ValidationError('Os outros descontos excedem 25% do líquido após INSS e IRT.');
  return {
    gross: money(total), items, previous: { gross: money(prior?.gross ?? 0n), ...previous },
    current: { inssBase: money(newInss), irtSubject: money(newIrt),
      inssEmployee: money(employee), inssEmployer: money(employer), irt: money(irt) },
    monthly: { gross: money((prior?.gross ?? 0n) + total), ...monthly },
    afterTax: money(afterTax), deductionLimit: money(deductionLimit), otherDeductions: money(otherDeductions),
    net: money(afterTax - otherDeductions), employerCredit: gross.employerCredit,
  };
}
