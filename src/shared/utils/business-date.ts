export const BUSINESS_TIME_ZONE = 'Africa/Luanda';

const isoBusinessDate = new Intl.DateTimeFormat('sv-SE', {
  timeZone: BUSINESS_TIME_ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

export function businessDate(now: Date = new Date()): string {
  const parts = isoBusinessDate.formatToParts(now);
  const get = (part: Intl.DateTimeFormatPartTypes) => parts.find(({ type }) => type === part)?.value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}
