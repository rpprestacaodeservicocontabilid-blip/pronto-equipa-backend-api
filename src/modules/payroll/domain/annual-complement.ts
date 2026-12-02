import { ValidationError } from '../../../shared/errors/app.error';
import { allowanceCents } from '../../salary-structure/domain/recurring-allowance';
import { salaryMoney } from '../../salary-structure/domain/services/salary-component-evaluator.service';

export function annualComplement(base: string, fullMonths: number, percentage: string | number) {
  if (!Number.isInteger(fullMonths) || fullMonths < 0 || fullMonths > 12)
    throw new ValidationError('Indique entre 0 e 12 meses completos de serviço.');
  const percent = String(percentage);
  if (!/^\d{1,5}(\.\d{1,4})?$/.test(percent)) throw new ValidationError('Percentagem inválida.');
  const [whole, fraction = ''] = percent.split('.');
  const units = BigInt(whole) * 10_000n + BigInt(fraction.padEnd(4, '0'));
  if (units < 500_000n || units > 100_000_000n)
    throw new ValidationError('A percentagem deve estar entre 50% e 10.000%.');
  const divisor = 12n * 100n * 10_000n;
  return salaryMoney((allowanceCents(base) * BigInt(fullMonths) * units * 2n + divisor) / (divisor * 2n));
}

export function suggestChristmasMonths(year: number, admissionDate: string, terminationDate: string | null) {
  const first = `${year}-01-01`;
  const last = `${year}-12-31`;
  const from = admissionDate > first ? admissionDate : first;
  const to = terminationDate && terminationDate < last ? terminationDate : last;
  if (from > to) return 0;
  const start = new Date(`${from}T00:00:00Z`);
  const exclusiveEnd = new Date(Date.parse(`${to}T00:00:00Z`) + 86_400_000);
  if (!Number.isFinite(+start) || !Number.isFinite(+exclusiveEnd))
    throw new ValidationError('As datas de serviço devem ser válidas.');
  const months = (exclusiveEnd.getUTCFullYear() - start.getUTCFullYear()) * 12 +
    exclusiveEnd.getUTCMonth() - start.getUTCMonth() -
    Number(exclusiveEnd.getUTCDate() < start.getUTCDate());
  return Math.min(12, Math.max(0, months));
}
