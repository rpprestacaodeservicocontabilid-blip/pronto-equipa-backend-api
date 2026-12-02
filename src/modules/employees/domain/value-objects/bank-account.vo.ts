import { isAngolanIban, normalizeIban } from '../../../../shared/utils/angolan-iban';

export class BankAccount {
  readonly bankName: string;
  readonly accountName: string;
  readonly accountNumber: string;
  readonly iban: string | null;

  constructor(input: {
    bankName: string;
    accountName: string;
    accountNumber: string;
    iban?: string | null;
  }) {
    this.bankName = this.required(input.bankName, 'Bank name', 120);
    this.accountName = this.required(input.accountName, 'Account name', 150);
    this.accountNumber = this.required(input.accountNumber, 'Account number', 50);
    this.iban = input.iban == null ? null : normalizeIban(input.iban);
    if (this.iban !== null && !isAngolanIban(this.iban)) {
      throw new Error('IBAN must contain AO followed by 23 digits.');
    }
  }

  private required(value: string, field: string, maxLength: number): string {
    const normalized = value.trim();
    if (!normalized || normalized.length > maxLength) {
      throw new Error(`${field} must contain 1 to ${maxLength} characters.`);
    }
    return normalized;
  }
}
