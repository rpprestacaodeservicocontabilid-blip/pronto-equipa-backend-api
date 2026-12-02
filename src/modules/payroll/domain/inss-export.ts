import { ConflictError, ValidationError } from '../../../shared/errors/app.error';
import { reconcileMonthlyPayroll, type MonthlyPayrollEntry } from './monthly-payroll-export';
import { cents } from './payroll-result';

export interface InssWorker {
  name: string;
  registration: string;
  admissionDate?: string;
  effectiveBase: bigint;
  additionalRemuneration: bigint;
}

export interface InssMunicipality {
  province: string;
  municipality: string;
  code: string;
}

export function consolidateInss(entries: MonthlyPayrollEntry[]): InssWorker[] {
  return reconcileMonthlyPayroll(entries).map(employee => {
    if (employee.regime !== 'GENERAL')
      throw new ConflictError(`Trabalhador ${employee.employeeId}. O perfil TXT do INSS exige regime geral.`);
    const effectiveBase = employee.earnings.get('BASE_SALARY') ?? 0n;
    return {
      name: employee.name, registration: employee.fiscal?.inss ?? '', admissionDate: employee.admissionDate, effectiveBase,
      additionalRemuneration: cents(employee.inssBase) - effectiveBase,
    };
  });
}

const municipalityAliases: Record<string, string> = {
  INGOMBOTAS: 'INGOMBOTA',
  QUICAMA: 'KISSAMA',
  QUISSAMA: 'KISSAMA',
};

function locationKey(value: string) {
  const key = value.normalize('NFD').replace(/\p{Diacritic}/gu, '').toUpperCase().replace(/[^A-Z0-9]/g, '')
    .replace(/^CUANZA/, 'KWANZA').replace(/^KUANZA/, 'KWANZA');
  return municipalityAliases[key] ?? key;
}

export function findInssMunicipalityCode(province: string, municipality: string, catalog: readonly InssMunicipality[]) {
  const provinceKey = locationKey(province);
  const municipalityKey = locationKey(municipality);
  if (!provinceKey || !municipalityKey) return '0000';
  const codes = new Set(catalog.filter(row => /^\d{4}$/.test(row.code) &&
    locationKey(row.province) === provinceKey && locationKey(row.municipality) === municipalityKey)
    .map(row => row.code));
  return codes.size === 1 ? [...codes][0] : '0000';
}

function registration(value: unknown, width: number) {
  const raw = typeof value === 'string' ? value.trim() : '';
  return /^\d+$/.test(raw) && /[1-9]/.test(raw) && raw.length <= width ? raw.padStart(width, '0') : null;
}

function dateField(value: string | undefined, month: string) {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value.slice(0, 4) < '1900' || value.slice(0, 7) > month)
    return null;
  const date = new Date(`${value}T00:00:00.000Z`);
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value) return null;
  const [year, monthNumber, day] = value.split('-');
  return `${day}${monthNumber}${year}`;
}

function amountField(value: bigint) {
  if (value < 0n || value >= 100_000_000_000_000n)
    throw new ConflictError('O TXT do INSS só admite montantes não negativos com até 14 algarismos em cêntimos.');
  return value.toString().padStart(14, '0');
}

export function buildInssTxt(month: string, companyRegistration: string, workers: readonly InssWorker[]) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month) || month.slice(0, 4) < '1900')
    throw new ValidationError('Competência mensal inválida para o TXT do INSS.');
  const contributor = registration(companyRegistration, 9);
  if (!contributor) throw new ConflictError('Indique uma inscrição INSS da empresa com 1 a 9 algarismos.');
  if (!workers.length) throw new ConflictError('A competência não tem trabalhadores para exportação INSS.');
  const [year, monthNumber] = month.split('-');
  const header = `0027${monthNumber}${year}N${contributor}`.padEnd(180, ' ');
  const insured = new Set<string>();
  const details = workers.map(worker => {
    const number = registration(worker.registration, 10);
    if (!number) throw new ConflictError('Inscrição do segurado inválida para o TXT do INSS. Use até 10 algarismos.');
    if (insured.has(number)) throw new ConflictError(`Inscrição de segurado repetida no TXT do INSS: ${number}.`);
    insured.add(number);
    const name = worker.name.normalize('NFD').replace(/\p{Diacritic}/gu, '').replace(/\s+/g, ' ').trim().toUpperCase();
    if (!/^[\x20-\x7e]{1,60}$/.test(name)) throw new ConflictError(`Nome do segurado ${number} inválido para o TXT do INSS.`);
    const admission = dateField(worker.admissionDate, month);
    if (!admission) throw new ConflictError(`Data de admissão inválida para o segurado ${number}.`);
    return `1${number}${' '.repeat(20)}${name.padEnd(75, ' ')}${amountField(worker.effectiveBase)}` +
      `${amountField(worker.additionalRemuneration)}${admission}${' '.repeat(38)}`;
  });
  const footer = `99${'0'.repeat(48)}${' '.repeat(130)}`;
  return {
    filename: `${contributor.replace(/^0+/, '')}${year}${monthNumber}0.txt`,
    buffer: Buffer.from([header, ...details, footer].join('\r\n'), 'ascii'),
  };
}
