import { ValidationError } from '../../../../shared/errors/app.error';
import { Money } from '../value-objects/money.vo';

export interface RepaymentInstallment {
  number: number;
  dueDate: string;
  principalDue: string;
  interestDue: string;
  totalDue: string;
}

export class RepaymentPlanGenerator {
  generate(input: {
    principal: string;
    currency: string;
    installmentCount: number;
    firstDueDate: string;
    frequency: 'MONTHLY' | 'BIWEEKLY' | 'WEEKLY';
    annualInterestBps: number;
    fixedInstallmentAmount?: string | null;
  }): RepaymentInstallment[] {
    if (
      !Number.isInteger(input.installmentCount) ||
      input.installmentCount < 1 ||
      input.installmentCount > 240
    ) {
      throw new ValidationError('Installment count must be between 1 and 240.');
    }
    const firstDate = new Date(`${input.firstDueDate}T00:00:00.000Z`);
    if (
      Number.isNaN(firstDate.getTime()) ||
      firstDate.toISOString().slice(0, 10) !== input.firstDueDate
    ) {
      throw new ValidationError('A valid first installment date is required.');
    }
    if (
      !Number.isInteger(input.annualInterestBps) ||
      input.annualInterestBps < 0 ||
      input.annualInterestBps > 100_000
    ) {
      throw new ValidationError('Interest rate must be provided in basis points.');
    }
    const principal = Money.create(input.principal, input.currency);
    if (principal.cents === 0n) throw new ValidationError('Principal must be greater than zero.');

    const rate = BigInt(input.annualInterestBps);
    const fixed = input.fixedInstallmentAmount == null ? null : Money.create(input.fixedInstallmentAmount, input.currency).cents;
    if (fixed !== null && (fixed <= 0n || rate !== 0n || input.frequency !== 'MONTHLY'))
      throw new ValidationError('A prestação fixa deve ser positiva e aplica-se ao plano mensal sem juros.');
    if (fixed !== null && fixed * 240n < principal.cents)
      throw new ValidationError('A prestação fixa não liquida o empréstimo dentro de 240 meses.');
    const totalInterest =
      (principal.cents * rate * BigInt(input.installmentCount) + 60_000n) / 120_000n;
    const count = BigInt(input.installmentCount);
    const rounded = (total: bigint) => (total * 2n + count) / (2n * count);
    const step = fixed ?? rounded(principal.cents);
    const target = fixed !== null ? Math.min(240, Number((principal.cents + fixed - 1n) / fixed)) :
      step === 0n ? 1 : input.installmentCount;
    const installments: RepaymentInstallment[] = [];
    let principalLeft = principal.cents;
    let interestLeft = totalInterest;

    for (let index = 0; index < target && (principalLeft > 0n || interestLeft > 0n); index++) {
      const last = index === target - 1;
      const principalDue = last || step > principalLeft ? principalLeft : step;
      const baseInterest = rounded(totalInterest);
      const interestDue = last || baseInterest > interestLeft ? interestLeft : baseInterest;
      principalLeft -= principalDue;
      interestLeft -= interestDue;

      const dueDate = new Date(firstDate);
      if (input.frequency === 'MONTHLY') {
        const targetMonth = firstDate.getUTCMonth() + index;
        dueDate.setUTCDate(1);
        dueDate.setUTCMonth(targetMonth);
        const lastDay = new Date(
          Date.UTC(dueDate.getUTCFullYear(), dueDate.getUTCMonth() + 1, 0),
        ).getUTCDate();
        dueDate.setUTCDate(Math.min(firstDate.getUTCDate(), lastDay));
      } else {
        dueDate.setUTCDate(
          dueDate.getUTCDate() + index * (input.frequency === 'BIWEEKLY' ? 14 : 7),
        );
      }
      const money = (cents: bigint): string => Money.fromCents(cents, input.currency).toString();

      installments.push({
        number: index + 1,
        dueDate: dueDate.toISOString().slice(0, 10),
        principalDue: money(principalDue),
        interestDue: money(interestDue),
        totalDue: money(principalDue + interestDue),
      });
    }
    return installments;
  }
}
