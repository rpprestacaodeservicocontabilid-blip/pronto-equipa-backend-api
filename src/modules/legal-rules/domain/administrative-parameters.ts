import { z } from 'zod';

const day = z.iso.date().refine(value => value >= '1000-01-01');
export const administrativeParameter = z.object({
  category: z.enum(['IRT', 'INSS', 'OTHER']),
  title: z.string().trim().min(1).max(200),
  source: z.string().trim().min(1).max(2000),
  effectiveFrom: day,
  effectiveTo: day.nullable().default(null),
}).strict().refine(value => !value.effectiveTo || value.effectiveTo >= value.effectiveFrom, 'O fim da vigência precede o início.');
export type AdministrativeParameter = z.infer<typeof administrativeParameter>;
export type ParameterState = 'PENDING' | 'VALIDATED' | 'REVOKED';

export const parameterMonth = z.string().regex(/^[1-9]\d{3}-(0[1-9]|1[0-2])$/);
export function administrativeMonthRange(month: string) {
  const [year, number] = month.split('-').map(Number);
  return { start: `${month}-01`, end: new Date(Date.UTC(year, number, 0)).toISOString().slice(0, 10) };
}

export function administrativeEligibility<T extends AdministrativeParameter & { state: ParameterState }>(
  parameters: T[], start: string, end: string,
) {
  const valid = parameters.filter(row => row.state === 'VALIDATED' &&
    row.effectiveFrom <= start && (row.effectiveTo == null || row.effectiveTo >= end));
  const irt = valid.filter(row => row.category === 'IRT');
  const inss = valid.filter(row => row.category === 'INSS');
  return { start, end, eligible: irt.length > 0 && inss.length > 0, irt, inss };
}
