import { ConflictError, ValidationError } from '../../../shared/errors/app.error';
import { normalizeIban } from '../../../shared/utils/angolan-iban';
import { cents, money, signedCents } from './payroll-result';

export interface BaiBalance {
  employeeId: string;
  net: string;
  paid: string;
  balance: string;
  pendingBank?: boolean;
}

export interface BaiBankDetails {
  name: string;
  accountName?: string | null;
  iban?: string | null;
  email?: string | null;
}

export interface BaiBeneficiary {
  iban: string;
  amount: string;
  name: string;
  reference: string;
  email: string;
}

export interface BaiExport {
  nib: string;
  paymentDate: string;
  reference: string;
  beneficiaries: BaiBeneficiary[];
}

export function consolidateBaiBalances(entries: readonly BaiBalance[]) {
  const workers = new Map<string, { net: bigint; paid: bigint; balance: bigint }>();
  for (const row of entries) {
    const net = cents(row.net);
    const paid = signedCents(row.paid);
    const balance = signedCents(row.balance);
    if (balance < 0n || paid > net)
      throw new ConflictError(`O trabalhador ${row.employeeId} tem um pagamento acima do líquido.`);
    if (paid < 0n || net - paid !== balance)
      throw new ConflictError(`O saldo salarial do trabalhador ${row.employeeId} não reconcilia.`);
    if (balance > 0n && row.pendingBank)
      throw new ConflictError(`O trabalhador ${row.employeeId} tem um pagamento bancário por confirmar.`);
    const worker = workers.get(row.employeeId) ?? { net: 0n, paid: 0n, balance: 0n };
    worker.net += net;
    worker.paid += paid;
    worker.balance += balance;
    workers.set(row.employeeId, worker);
  }
  return [...workers.entries()].filter(([, worker]) => worker.balance > 0n)
    .map(([employeeId, worker]) => ({ employeeId, net: money(worker.net), paid: money(worker.paid), balance: money(worker.balance) }));
}

export function baiDebitNib(bank: { iban?: string | null; accountNumber?: string | null } | null) {
  const accounts = new Set([bank?.iban, bank?.accountNumber].map(value =>
    normalizeIban(value ?? '').replace(/^AO06/, '')).filter(value => /^0040\d{17}$/.test(value)));
  if (!accounts.size) throw new ConflictError('A conta debitada exige NIB iniciado por 0040 ou o IBAN AO06 correspondente.');
  if (accounts.size > 1) throw new ConflictError('Os dados bancários da empresa indicam duas contas BAI diferentes.');
  return [...accounts][0];
}

export function validateBaiTerms(paymentDate: string, reference: string) {
  const date = new Date(`${paymentDate}T00:00:00.000Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(paymentDate) || !Number.isFinite(date.getTime()) ||
      date.toISOString().slice(0, 10) !== paymentDate || paymentDate < '1900-01-01')
    throw new ValidationError('Indique uma data de pagamento válida para o XLS.');
  const trimmed = reference.trim();
  if (trimmed.length < 3 || trimmed.length > 200)
    throw new ValidationError('A referência deve ter entre 3 e 200 caracteres.');
  return { paymentDate, reference: trimmed };
}

export function prepareBaiBeneficiaries(workers: ReturnType<typeof consolidateBaiBalances>,
  bankDetails: ReadonlyMap<string, BaiBankDetails>, reference: string) {
  return workers.map(worker => {
    const bank = bankDetails.get(worker.employeeId);
    const iban = normalizeIban(bank?.iban ?? '');
    const name = bank?.accountName?.trim() || bank?.name.trim() || '';
    if (!/^AO06\d{21}$/.test(iban) || !name)
      throw new ConflictError(`Indique o nome e o IBAN AO06 do beneficiário ${worker.employeeId}.`);
    return { iban, amount: worker.balance, name, reference, email: bank?.email?.trim() ?? '' };
  });
}
