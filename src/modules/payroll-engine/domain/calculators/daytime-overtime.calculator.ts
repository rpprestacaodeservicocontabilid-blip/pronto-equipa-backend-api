import { PayrollEngineError } from '../errors/payroll-engine.error';
import { Money } from '../value-objects/money.vo';

export function calculateDaytimeOvertime(base: string, weeklyHours: string, monthlyMinutes: number) {
  Money.validateInput(base, 'Salário-base');
  if (!/^\d{1,2}(\.\d{1,6})?$/.test(weeklyHours) || !Number.isSafeInteger(monthlyMinutes) || monthlyMinutes < 0)
    throw new PayrollEngineError('Indique o horário semanal e os minutos mensais válidos.', 'INVALID_OVERTIME_INPUT');
  const week = Money.parse(weeklyHours);
  if (week.isZero() || week.compare(Money.parse('54')) > 0)
    throw new PayrollEngineError('O horário semanal deve ser positivo e até 54 horas.', 'INVALID_OVERTIME_INPUT');
  const minutes = BigInt(monthlyMinutes);
  const fraction = minutes % 60n;
  const halfHours = (minutes / 60n) * 2n + (fraction < 15n ? 0n : fraction < 45n ? 1n : 2n);
  if (halfHours * 30n > BigInt(Number.MAX_SAFE_INTEGER))
    throw new PayrollEngineError('Total de minutos fora do limite técnico.', 'INVALID_OVERTIME_INPUT');
  const first = halfHours > 60n ? 60n : halfHours;
  const extra = halfHours - first;
  const annualBase = Money.parse(base).micros * 12n;
  const divisor = week.micros * 52n;
  // Four quarter-rates per hour and two half-hours per hour. Round once to cents.
  const numerator = annualBase * 100n * (first * 6n + extra * 7n);
  const denominator = divisor * 8n;
  const cents = (numerator * 2n + denominator) / (denominator * 2n);
  const amount = Money.fromMicros(cents * 10000n).toString();
  Money.validateInput(amount, 'Horas extraordinárias');
  return { hourlyReference: Money.fromMicros(annualBase * 1000000n / divisor).toString(),
    payableMinutes: Number(halfHours * 30n), amount };
}
