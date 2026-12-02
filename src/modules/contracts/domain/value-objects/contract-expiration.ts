import { ValidationError } from '../../../../shared/errors/app.error';
import { ContractPeriod } from './contract-period.vo';

export const DEFAULT_EXPIRATION_WINDOWS = [7, 15, 30] as const;
const dayMs = 86_400_000;
const timestamp = (date: string) => Date.parse(date + 'T00:00:00Z');

export function addCivilDays(date: string, days: number): string {
  return new Date(timestamp(date) + days * dayMs).toISOString().slice(0, 10);
}

export function remainingCivilDays(now: string, endDate: string): number {
  return (timestamp(endDate) - timestamp(now)) / dayMs;
}

export function validateExpirationWindows(windows: readonly number[]): number[] {
  if (windows.length < 1 || windows.length > 12 ||
      windows.some(days => !Number.isInteger(days) || days < 1 || days > 365) ||
      new Set(windows).size !== windows.length)
    throw new ValidationError('Expiration windows must contain 1 to 12 distinct periods of 1 to 365 days.');
  return [...windows].sort((a, b) => a - b);
}

export function validateReferenceDate(date: string): void {
  ContractPeriod.create(date, null);
}
