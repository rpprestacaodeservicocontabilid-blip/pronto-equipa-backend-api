export function normalizeIban(value: string): string {
  return value.replace(/\s+/g, '').toUpperCase();
}

export function isAngolanIban(value: string): boolean {
  return /^AO[0-9]{23}$/.test(normalizeIban(value));
}
