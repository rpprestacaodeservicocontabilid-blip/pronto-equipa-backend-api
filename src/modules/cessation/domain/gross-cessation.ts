import { z } from 'zod';
import { ValidationError } from '../../../shared/errors/app.error';
import { annualComplement } from '../../payroll/domain/annual-complement';
import { allowanceAmountPattern } from '../../salary-structure/domain/recurring-allowance';
import { salaryCents, salaryMoney } from '../../salary-structure/domain/services/salary-component-evaluator.service';

const dayMs = 86_400_000;
export const cessationDate = z.string().date().refine(value => value >= '1000-01-01', 'Indique uma data válida.');
const amount = z.string().regex(allowanceAmountPattern, 'Indique um montante não negativo com até duas casas.');
const days = z.string().regex(/^(0|[1-9]\d{0,5})(\.\d{1,2})?$/, 'Indique dias não negativos com até duas casas.');
const basis = z.string().trim().min(10).max(4000);
const percentage = z.string().regex(/^\d{1,5}(\.\d{1,2})?$/)
  .refine(value => Number(value) >= 50 && Number(value) <= 10_000, 'Indique uma percentagem de 50 a 10.000.');
const gratuity = z.object({ percentage, paid: amount }).strict();

export const cessationReasons = {
  OBJECTIVE_CAUSE: 'LGT, arts. 289.º, 295.º e 308.º',
  INSOLVENCY_OR_EXTINCTION: 'LGT, arts. 278.º, 279.º e 307.º',
  UNLAWFUL_OR_RECOGNIZED_INDIRECT_DISMISSAL: 'LGT, arts. 300.º, 303.º e 310.º',
  SPECIFIC_NON_REINSTATEMENT: 'LGT, art. 309.º',
  WRITTEN_AGREEMENT: 'LGT, art. 280.º',
  WORKER_RESIGNATION: 'LGT, art. 305.º',
  CONFIRMED_END_OF_TERM: 'LGT, art. 17.º',
  CONFIRMED_DISCIPLINARY_DISMISSAL: 'LGT, arts. 281.º–283.º',
} as const;
type CessationReason = keyof typeof cessationReasons;

export const grossCessationInput = z.object({
  reason: z.enum(Object.keys(cessationReasons) as [CessationReason, ...CessationReason[]]),
  effectiveMonths: z.number().int().min(0).max(12),
  documentationBasis: basis,
  documents: z.array(z.string().trim().min(1).max(500)).min(1).max(50),
  confirmations: z.object({
    procedure: z.literal(true), seniority: z.literal(true), effectiveService: z.literal(true),
    vacation: z.literal(true), paymentsReconciled: z.literal(true), notice: z.literal(true),
    documents: z.literal(true),
  }).strict(),
  vacation: z.object({ vestedDays: days, proportionalDays: days, dailyValue: amount, dailyValueBasis: basis.optional() }).strict(),
  vacationGratuity: gratuity,
  christmasGratuity: gratuity,
  unpaidGrossWages: amount,
  otherCredits: amount,
  noticeToWorker: amount,
  employerCredit: amount,
  agreementAmount: amount.optional(),
}).strict();

export type GrossCessationInput = z.infer<typeof grossCessationInput>;

function completedMonths(from: string, through: string) {
  const start = new Date(`${from}T00:00:00Z`);
  const end = new Date(Date.parse(`${through}T00:00:00Z`) + dayMs);
  const months = (end.getUTCFullYear() - start.getUTCFullYear()) * 12 + end.getUTCMonth() - start.getUTCMonth();
  const monthEnd = new Date(end);
  monthEnd.setUTCMonth(end.getUTCMonth() + 1, 0);
  const anniversary = Math.min(start.getUTCDate(), monthEnd.getUTCDate());
  return months - Number(end.getUTCDate() < anniversary);
}

export function cessationService(admissionDate: string, endDate: string) {
  if (!cessationDate.safeParse(admissionDate).success || !cessationDate.safeParse(endDate).success || endDate < admissionDate)
    throw new ValidationError('Informe datas válidas e um último dia de vínculo igual ou posterior à admissão.');
  const fullMonths = completedMonths(admissionDate, endDate);
  const completeYears = Math.floor(fullMonths / 12);
  const remainingMonths = fullMonths % 12;
  const firstOfYear = `${endDate.slice(0, 4)}-01-01`;
  return {
    fullMonths, completeYears, remainingMonths, indemnityYears: completeYears + Number(remainingMonths >= 3),
    maxEffectiveMonths: Math.min(12, completedMonths(admissionDate > firstOfYear ? admissionDate : firstOfYear, endDate)),
  };
}

const halfUp = (numerator: bigint, denominator: bigint) => (numerator + denominator / 2n) / denominator;

function compensation(base: bigint, years: number, input: GrossCessationInput) {
  if (input.reason === 'WRITTEN_AGREEMENT') {
    if (input.agreementAmount === undefined) throw new ValidationError('Indique o valor do acordo escrito.');
    return salaryCents(input.agreementAmount);
  }
  if (input.agreementAmount !== undefined) throw new ValidationError('O valor de acordo aplica-se ao mútuo acordo escrito.');
  switch (input.reason) {
    case 'OBJECTIVE_CAUSE':
      return halfUp(base * BigInt(2 * Math.min(years, 5) + Math.max(years - 5, 0)), 2n);
    case 'INSOLVENCY_OR_EXTINCTION':
    case 'SPECIFIC_NON_REINSTATEMENT':
      return halfUp(base * BigInt(years), 2n);
    case 'UNLAWFUL_OR_RECOGNIZED_INDIRECT_DISMISSAL':
      return base * BigInt(Math.max(3, years));
    default:
      return 0n;
  }
}

function gratuityBalance(base: string, months: number, entry: z.infer<typeof gratuity>) {
  const proportional = annualComplement(base, months, entry.percentage);
  const paid = salaryCents(entry.paid);
  const balance = salaryCents(proportional) - paid;
  return { proportional, paid: salaryMoney(paid),
    due: salaryMoney(balance > 0n ? balance : 0n), overpaid: salaryMoney(balance < 0n ? -balance : 0n) };
}

export function calculateGrossCessation(admissionDate: string, endDate: string, base: string, input: GrossCessationInput) {
  const service = cessationService(admissionDate, endDate);
  const baseCents = salaryCents(base);
  if (!baseCents) throw new ValidationError('A base em vigor deve ser positiva.');
  if (input.effectiveMonths > service.maxEffectiveMonths)
    throw new ValidationError('Os meses efectivos confirmados excedem os meses completos de vínculo no ano.');
  const compensationCents = compensation(baseCents, service.indemnityYears, input);
  const vacationDays = salaryCents(input.vacation.vestedDays) + salaryCents(input.vacation.proportionalDays);
  const dailyValue = salaryCents(input.vacation.dailyValue);
  if (vacationDays > 0n && (dailyValue === 0n || !input.vacation.dailyValueBasis))
    throw new ValidationError('Indique um valor diário positivo e respectivo fundamento para as férias não gozadas.');
  const unusedVacation = halfUp(vacationDays * dailyValue, 100n);
  const vacationGratuity = gratuityBalance(base, input.effectiveMonths, input.vacationGratuity);
  const christmasGratuity = gratuityBalance(base, input.effectiveMonths, input.christmasGratuity);
  const gross = compensationCents + unusedVacation + salaryCents(vacationGratuity.due) + salaryCents(christmasGratuity.due)
    + salaryCents(input.unpaidGrossWages) + salaryCents(input.otherCredits) + salaryCents(input.noticeToWorker);
  return {
    service, confirmedEffectiveMonths: input.effectiveMonths, suggestedProportionalVacationDays: 2 * input.effectiveMonths,
    compensation: salaryMoney(compensationCents), compensationBasis: cessationReasons[input.reason],
    unusedVacation: salaryMoney(unusedVacation), vacationGratuity, christmasGratuity,
    unpaidGrossWages: salaryMoney(salaryCents(input.unpaidGrossWages)), otherCredits: salaryMoney(salaryCents(input.otherCredits)),
    noticeToWorker: salaryMoney(salaryCents(input.noticeToWorker)), employerCredit: salaryMoney(salaryCents(input.employerCredit)),
    grossTotal: salaryMoney(gross),
  };
}
