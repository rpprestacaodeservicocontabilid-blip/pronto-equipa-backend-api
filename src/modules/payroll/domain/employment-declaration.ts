import { ConflictError, ValidationError } from '../../../shared/errors/app.error';
import { businessDate } from '../../../shared/utils/business-date';
import { money, signedCents } from './payroll-result';

export const declarationFormats = ['DOCX', 'PDF'] as const;
export type DeclarationFormat = typeof declarationFormats[number];

export interface DeclarationTerms {
  employeeId: string;
  referenceMonth: string;
  issueDate?: string;
  location: string;
  purpose: string;
  signatoryName: string;
  signatoryRole: string;
}

type ValidatedTerms = ReturnType<typeof validateDeclarationTerms>;
export interface EmploymentDeclaration extends ValidatedTerms {
  employerName: string;
  employerNif: string;
  employeeName: string;
  employeeNif: string;
  admissionDate: string;
  job: string;
  net: string;
}

const requiredText = (value: unknown, limit: number) => typeof value === 'string' && value.trim().length > 0 &&
  value.trim().length <= limit && !/[\u0000-\u001f\u007f\ufffe\uffff]/u.test(value);

function isDate(value: string) {
  if (!/^\d{4}-(0[1-9]|1[0-2])-\d{2}$/.test(value) || value.startsWith('0000')) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export function validateDeclarationTerms(input: DeclarationTerms) {
  const issueDate = input.issueDate ?? businessDate();
  if (!isDate(issueDate) || !/^(?!0000)\d{4}-(0[1-9]|1[0-2])$/.test(input.referenceMonth) ||
      input.referenceMonth > issueDate.slice(0, 7))
    throw new ValidationError('Indique uma data de emissão válida e um mês de referência até à emissão.');
  const limits = { location: 150, purpose: 500, signatoryName: 200, signatoryRole: 150 } as const;
  for (const key of Object.keys(limits) as Array<keyof typeof limits>) {
    if (!requiredText(input[key], limits[key])) throw new ValidationError(`Campo ${key} inválido para a declaração.`);
  }
  return { employeeId: input.employeeId, referenceMonth: input.referenceMonth, issueDate,
    location: input.location.trim(), purpose: input.purpose.trim(),
    signatoryName: input.signatoryName.trim(), signatoryRole: input.signatoryRole.trim() };
}

export function assertEmploymentEligibility(employee: {
  status: string; archivedAt: unknown; admissionDate: string; terminationDate: string | null;
}, issueDate: string) {
  if (employee.status !== 'ACTIVE' || employee.archivedAt ||
      (employee.terminationDate !== null && (!isDate(employee.terminationDate) || employee.terminationDate <= issueDate)))
    throw new ConflictError('A declaração exige um trabalhador activo e com vínculo na data de emissão.');
  if (!isDate(employee.admissionDate) || employee.admissionDate > issueDate)
    throw new ConflictError('A admissão deve ser válida e ocorrer até à data de emissão.');
}

export function assertDeclarationIdentity(data: Pick<EmploymentDeclaration,
  'employerName' | 'employerNif' | 'employeeName' | 'employeeNif' | 'job'>) {
  const nif = /^[A-Z0-9]{9,14}$/i;
  if (!requiredText(data.employerName, 200) || !requiredText(data.employeeName, 201) ||
      !nif.test(data.employerNif) || !nif.test(data.employeeNif) || !requiredText(data.job, 200))
    throw new ConflictError('Complete a designação, o NIF da empresa e do trabalhador e a função na ficha.');
}

export function declarationNet(closings: ReadonlyArray<{ id: string; net: string }>) {
  if (!closings.length) throw new ConflictError('O trabalhador não tem fechos salariais no mês de referência.');
  const entries = new Map<string, bigint>();
  for (const closing of closings) {
    const value = signedCents(closing.net);
    if (entries.has(closing.id) && entries.get(closing.id) !== value)
      throw new ConflictError('Foram encontrados valores diferentes para o mesmo fecho.');
    entries.set(closing.id, value);
  }
  const net = [...entries.values()].reduce((total, value) => total + value, 0n);
  if (net < 0n) throw new ConflictError('A remuneração líquida do mês é negativa.');
  return money(net);
}
