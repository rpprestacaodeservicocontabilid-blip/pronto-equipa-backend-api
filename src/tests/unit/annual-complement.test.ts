import { annualComplement, suggestChristmasMonths } from '../../modules/payroll/domain/annual-complement';

describe('Annual remuneration complement', () => {
  it('quantizes the proportion once and enforces confirmed months and percentage bounds', () => {
    expect(annualComplement('300000.00', 7, 50)).toBe('87500.00');
    expect(annualComplement('0.01', 12, 50)).toBe('0.01');
    expect(annualComplement('100.00', 12, '10000.00')).toBe('10000.00');
    expect(annualComplement('300000.00', 0, 100)).toBe('0.00');
    expect(() => annualComplement('300000.00', 12, 49.99)).toThrow();
    expect(() => annualComplement('300000.00', 12, 10001)).toThrow();
    expect(() => annualComplement('300000.00', 1.5, 50)).toThrow();
  });

  it('projects through December and includes the final date of employment', () => {
    expect(suggestChristmasMonths(2026, '2025-03-05', null)).toBe(12);
    expect(suggestChristmasMonths(2026, '2026-07-01', null)).toBe(6);
    expect(suggestChristmasMonths(2026, '2025-03-05', '2026-07-31')).toBe(7);
    expect(suggestChristmasMonths(2026, '2026-07-02', null)).toBe(5);
    expect(suggestChristmasMonths(2026, '2025-03-05', '2025-12-31')).toBe(0);
  });
});
