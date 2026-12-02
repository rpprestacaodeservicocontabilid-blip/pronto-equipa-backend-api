import { ValidationError } from '../../../shared/errors/app.error';
import { salaryCents, salaryMoney } from './services/salary-component-evaluator.service';

export const recurringAllowanceCodes = [
  'MEAL', 'TRANSPORT', 'VACATION', 'CHRISTMAS', 'BONUS', 'COMMISSION', 'CASH_SHORTAGE',
  'HOUSING', 'ATTIRE', 'REPRESENTATION', 'OTHER_SUBJECT',
] as const;
export type RecurringAllowanceCode = typeof recurringAllowanceCodes[number];
export type RecurringAllowanceInput = { code: RecurringAllowanceCode; amount: string; active: boolean };
export const allowanceAmountPattern = /^(0|[1-9]\d{0,11})(\.\d{1,2})?$/;

export function allowanceCents(value: string): bigint {
  if (!allowanceAmountPattern.test(value)) throw new ValidationError('Montante de subsídio inválido.');
  return salaryCents(value);
}

export function allowanceMoney(cents: bigint) {
  const value = salaryMoney(cents);
  allowanceCents(value);
  return value;
}

const aliases: Record<string, RecurringAllowanceCode> = {
  FOOD: 'MEAL', MEAL_ALLOWANCE: 'MEAL', FOOD_ALLOWANCE: 'MEAL', ALIMENTACAO: 'MEAL', SUBSIDIO_ALIMENTACAO: 'MEAL',
  SUBSIDIO_DE_ALIMENTACAO: 'MEAL',
  TRANSPORT_ALLOWANCE: 'TRANSPORT', TRANSPORTE: 'TRANSPORT', SUBSIDIO_TRANSPORTE: 'TRANSPORT',
  SUBSIDIO_DE_TRANSPORTE: 'TRANSPORT',
  FERIAS: 'VACATION', SUBSIDIO_FERIAS: 'VACATION', VACATION_ALLOWANCE: 'VACATION',
  SUBSIDIO_DE_FERIAS: 'VACATION', GRATIFICACAO_DE_FERIAS: 'VACATION',
  NATAL: 'CHRISTMAS', SUBSIDIO_NATAL: 'CHRISTMAS', CHRISTMAS_ALLOWANCE: 'CHRISTMAS',
  SUBSIDIO_DE_NATAL: 'CHRISTMAS', GRATIFICACAO_NATAL: 'CHRISTMAS', GRATIFICACAO_DE_NATAL: 'CHRISTMAS',
  CHRISTMAS_BONUS: 'CHRISTMAS',
  PREMIO: 'BONUS', COMISSAO: 'COMMISSION', ABONO_DE_FALHAS: 'CASH_SHORTAGE', ABONO_FALHAS: 'CASH_SHORTAGE',
  RENDA_DE_CASA: 'HOUSING', RENDA_CASA: 'HOUSING', ATAVIO: 'ATTIRE', REPRESENTACAO: 'REPRESENTATION',
  OUTROS_SUJEITOS: 'OTHER_SUBJECT',
};

export function canonicalAllowance(code: string): string {
  const normalized = code.normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .trim().toUpperCase().replace(/[\s-]+/g, '_');
  return aliases[normalized] ?? normalized;
}

export const isChristmas = (code: unknown) => typeof code === 'string' && canonicalAllowance(code) === 'CHRISTMAS';
