import { businessDate } from '../../../shared/utils/business-date';

export function validityDate(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const date = value.slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  const timestamp = new Date(date + 'T00:00:00Z');
  return Number.isFinite(+timestamp) && timestamp.toISOString().slice(0, 10) === date ? date : null;
}

export function validityWindow(windows: readonly number[], now = new Date()) {
  const today = businessDate(now);
  const windowDays = Math.max(30, ...windows);
  const addDays = (days: number) =>
    new Date(Date.parse(today + 'T00:00:00Z') + days * 86_400_000).toISOString().slice(0, 10);
  return { today, windowDays, through: addDays(windowDays), before: addDays(windowDays + 1) };
}

export function classifyValidity(value: unknown, window: ReturnType<typeof validityWindow>) {
  const expiresOn = validityDate(value);
  const validity = expiresOn === null ? 'UNKNOWN' : expiresOn < window.today ? 'EXPIRED' :
    expiresOn <= window.through ? 'EXPIRING' : 'OUTSIDE_WINDOW';
  return { expiresOn, validity };
}
