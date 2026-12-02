import { ConflictError, ValidationError } from '../../../shared/errors/app.error';

export const absencePolicies = ['FIXED', 'ATTENDANCE', 'UNCONFIRMED'] as const;
export type AbsencePolicy = typeof absencePolicies[number];
export const absenceEffects = ['UNCONFIRMED', 'NO_LOSS', 'LOSS'] as const;
export const absenceQualifications = ['JUSTIFIED', 'UNJUSTIFIED', 'UNCLASSIFIED'] as const;

export interface AbsenceFields {
  reason: string;
  startDate: string;
  endDate: string;
  duration: string;
  unit: 'DAYS' | 'HOURS';
  qualification: typeof absenceQualifications[number];
  effect: typeof absenceEffects[number];
  attachmentIds: string[];
}

export interface LossTerms {
  weeklyMinutes: number;
  dailyMinutes: number;
  workingDays?: number;
  mealPolicy: AbsencePolicy;
  transportPolicy: AbsencePolicy;
  mealComponentCode?: string;
  transportComponentCode?: string;
}

export type AbsenceConference = { foundation: string } &
  ({ effect: 'NO_LOSS' } | ({ effect: 'LOSS' } & LossTerms));

const DAY_MS = 86_400_000;
const DURATION_SCALE = 1_000_000n;
const stamp = (date: string) => Date.parse(`${date}T00:00:00Z`);

export function dayCount(start: string, end: string) {
  return (stamp(end) - stamp(start)) / DAY_MS + 1;
}

export function durationUnits(duration: string): bigint {
  if (!/^\d{1,6}(?:\.\d{1,6})?$/.test(duration))
    throw new ValidationError('Indique uma duração decimal positiva.');
  const [whole, fraction = ''] = duration.split('.');
  const units = BigInt(whole) * DURATION_SCALE + BigInt(fraction.padEnd(6, '0'));
  if (units <= 0n) throw new ValidationError('Indique uma duração positiva.');
  return units;
}

export function confirmedMinutes(absence: AbsenceFields, terms: LossTerms) {
  const month = absence.startDate.slice(0, 7);
  if (!month.startsWith('2026-') || absence.endDate.slice(0, 7) !== month)
    throw new ValidationError('A conferência com perda exige um único mês de 2026. Reparta o intervalo.');
  const { weeklyMinutes, dailyMinutes } = terms;
  if (!Number.isInteger(weeklyMinutes) || weeklyMinutes < 1 || weeklyMinutes > 3240 ||
      !Number.isInteger(dailyMinutes) || dailyMinutes < 1 || dailyMinutes > 1440 || dailyMinutes > weeklyMinutes)
    throw new ValidationError('O horário diário e semanal confirmado é inválido.');
  const scaled = durationUnits(absence.duration) * BigInt(absence.unit === 'HOURS' ? 60 : dailyMinutes);
  if (scaled % DURATION_SCALE !== 0n)
    throw new ValidationError('A duração convertida deve corresponder a minutos inteiros.');
  const minutes = Number(scaled / DURATION_SCALE);
  if (minutes < 1 || minutes > dayCount(absence.startDate, absence.endDate) * dailyMinutes)
    throw new ValidationError('A duração excede o limite do intervalo e horário diário.');
  return minutes;
}

export function compatibleLossTerms(first: LossTerms, next: LossTerms) {
  if (first.weeklyMinutes !== next.weeklyMinutes || first.dailyMinutes !== next.dailyMinutes ||
      first.workingDays !== next.workingDays || first.mealPolicy !== next.mealPolicy ||
      first.transportPolicy !== next.transportPolicy || first.mealComponentCode !== next.mealComponentCode ||
      first.transportComponentCode !== next.transportComponentCode)
    throw new ConflictError('Conferências com horários ou políticas incompatíveis exigem segmentação.');
}

export function absenceExcess(
  records: Array<Pick<AbsenceFields, 'startDate' | 'endDate' | 'duration' | 'unit' | 'qualification'> & { id: string }>,
  today: string,
  normalDayMinutes: number | null,
) {
  const year = today.slice(0, 4);
  const month = today.slice(0, 7);
  const validDay = Number.isInteger(normalDayMinutes) && normalDayMinutes! >= 1 && normalDayMinutes! <= 1440;
  const daily = BigInt(validDay ? normalDayMinutes! : 1);
  const denominator = daily * DURATION_SCALE;
  let annual = 0n, monthly = 0n;
  const pendingIds: string[] = [];
  const unallocatedToMonthIds: string[] = [];
  for (const absence of records) {
    if (absence.qualification !== 'UNJUSTIFIED') continue;
    if (absence.startDate.slice(0, 4) !== year || absence.endDate.slice(0, 4) !== year ||
        absence.endDate > today || (absence.unit !== 'DAYS' && (absence.unit !== 'HOURS' || !validDay))) {
      pendingIds.push(absence.id);
      continue;
    }
    let numerator: bigint;
    try {
      numerator = durationUnits(absence.duration) * (absence.unit === 'DAYS' ? daily : 60n);
    } catch (error) {
      if (!(error instanceof ValidationError)) throw error;
      pendingIds.push(absence.id);
      continue;
    }
    annual += numerator;
    if (absence.startDate.slice(0, 7) !== absence.endDate.slice(0, 7))
      unallocatedToMonthIds.push(absence.id);
    else if (absence.startDate.startsWith(month)) monthly += numerator;
  }
  const monthDays = Number(monthly / denominator);
  const yearDays = Number(annual / denominator);
  const level = monthDays > 3 || yearDays > 12 ? 'REVIEW' : monthDays >= 3 || yearDays >= 12 ? 'NEAR' : 'NONE';
  return { year, month, monthDays, yearDays, level, pendingIds, unallocatedToMonthIds };
}
