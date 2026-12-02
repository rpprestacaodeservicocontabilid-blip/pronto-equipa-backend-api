import { z } from 'zod';
import { ConflictError, ValidationError } from '../../../shared/errors/app.error';
import { hash } from '../../payroll/domain/payroll-result';
import { allowanceAmountPattern } from '../../salary-structure/domain/recurring-allowance';

export const rentYear = z.coerce.number().int().min(2000).max(2100);
export const rentRevision = z.number().int().min(0).max(2147483646);
export const rentDate = z.iso.date().refine(value => value >= '1000-01-01');
const text = (max = 160) => z.string().trim().min(1).max(max);
const code = text(120);
const id = z.uuid().transform(value => value.toLowerCase());
const email = z.email().max(255);
const amount = z.string().regex(allowanceAmountPattern);
const documentKinds = ['BI', 'PASSPORT', 'RESIDENCE_PERMIT', 'OTHER'] as const;
const attachmentKinds = ['IDENTITY', 'WORK_VISA', 'OTHER'] as const;
const attachment = z.object({ documentId: id, kind: z.enum(attachmentKinds) }).strict();
const companyFields = z.object({
  address: text(500), email, phone: text(40), provinceCode: code, municipalityCode: code, employmentCenterCode: code,
}).partial().strict();
const centerFields = z.object({
  name: text(200), address: text(500), provinceCode: code, municipalityCode: code, activityCode: code,
  phone: text(40), email, instrument: text(200), postalCode: text(20),
}).partial().strict();
export const rentCenterInput = centerFields.extend({ id, organizationId: id.optional() });
export const rentConfiguration = z.object({
  regime: z.literal('REGULAR_ANNUAL'),
  company: companyFields,
  centers: z.array(rentCenterInput),
  attachments: z.array(id),
}).strict();
export const rentWorkerInput = z.object({
  nif: text(30), niss: text(40), birthDate: rentDate, admissionDate: rentDate, address: text(500),
  nationalityCode: code, angolanNationality: z.boolean(), provinceCode: code, municipalityCode: code, genderCode: code,
  maritalStatusCode: code, educationCode: code, categoryCode: code, employmentStatusCode: code, functionCode: code,
  document: z.object({
    kind: z.enum(documentKinds), code, number: text(60), issuedOn: rentDate, expiresOn: rentDate,
    visaNumber: text(60),
  }).partial().strict(),
  centerId: id, contractSalary: amount, contractSalaryEvidence: text(500),
  totalRemuneration: amount, totalConfirmed: z.boolean(),
  attachments: z.array(attachment).max(100),
}).partial().strict();
export const rentReview = z.object({
  companyInInefop: z.literal(true), centers: z.literal(true), workers: z.literal(true), attachments: z.literal(true),
}).strict();
export const rentFingerprint = z.string().regex(/^[a-f0-9]{64}$/);
export const rentDelivery = z.object({ date: rentDate, reference: text(200) }).strict();
export type RentConfiguration = z.infer<typeof rentConfiguration>;
export type RentWorkerInput = z.infer<typeof rentWorkerInput>;
export type RentReview = z.infer<typeof rentReview>;
export type RentCenterInput = z.infer<typeof rentCenterInput>;
export interface RentAttachment { documentId: string; kind: string; versionId: string | null; name: string | null }
export type RentCenter = RentCenterInput & { provinceName?: string; municipalityName?: string; workerCount: number };
export interface RentWorker extends Omit<RentWorkerInput, 'attachments'> {
  id: string; name: string; employeeNumber: string; archived: boolean; terminationDate?: string;
  referenceDate: string; salaryHistoryId?: number; salaryEffectiveFrom?: string; historicalSalary?: string;
  nationalityName?: string; provinceName?: string; municipalityName?: string; jobTitle?: string; jobCategory?: string;
  attachments: RentAttachment[];
}
export interface RentSnapshot {
  year: number;
  period: ReturnType<typeof rentPeriod>;
  regime: 'REGULAR_ANNUAL';
  company: z.infer<typeof companyFields> & { name: string; nif?: string; niss?: string; provinceName?: string;
    municipalityName?: string; demo: boolean };
  centers: RentCenter[];
  workers: RentWorker[];
  attachments: RentAttachment[];
}
export interface RentPending { scope: 'COMPANY' | 'CENTER' | 'WORKER'; id?: string; field: string; message: string }

export function rentPeriod(year: number) {
  return { start: `${year - 1}-04-01`, end: `${year}-03-31` };
}

export function rentWorkerIncluded(period: RentSnapshot['period'], admission?: string, termination?: string) {
  return (!admission || !rentDate.safeParse(admission).success || admission <= period.end) &&
    (!termination || !rentDate.safeParse(termination).success || termination >= period.start);
}

export function rentReference(period: RentSnapshot['period'], termination?: string) {
  return termination && rentDate.safeParse(termination).success && termination < period.end ? termination : period.end;
}

export function rentNameKey(value: string) {
  return value.normalize('NFD').replace(/\p{M}/gu, '').trim().replace(/\s+/g, ' ').toLocaleLowerCase('pt-AO');
}

const nif = (value?: string) => Boolean(value && /^[A-Z0-9-]{5,30}$/i.test(value) && /[1-9A-Z]/i.test(value));
const niss = (value?: string) => Boolean(value && /^[A-Z0-9-]{1,40}$/i.test(value) && /[1-9A-Z]/i.test(value));
const validDate = (value?: string): value is string => rentDate.safeParse(value).success;

export function rentPendencies(snapshot: RentSnapshot, today: string) {
  const issues: RentPending[] = [];
  const check = (scope: RentPending['scope'], recordId?: string) =>
    (ok: unknown, field: string, message: string) => {
      if (!ok) issues.push({ scope, ...(recordId && { id: recordId }), field, message });
    };
  const company = check('COMPANY');
  company(nif(snapshot.company.nif), 'nif', 'Indique o NIF da empresa.');
  company(niss(snapshot.company.niss), 'niss', 'Indique o NISS da empresa.');
  for (const [field, label] of Object.entries({
    name: 'Designação', address: 'Morada', provinceCode: 'Código da província',
    municipalityCode: 'Código do município', employmentCenterCode: 'Código do centro de emprego',
    email: 'E-mail válido', phone: 'Telefone',
  })) company(Boolean(snapshot.company[field as keyof RentSnapshot['company']]) &&
    (field !== 'email' || email.safeParse(snapshot.company.email).success), field, `${label} da empresa em falta.`);
  company(snapshot.attachments.every(item => item.versionId), 'attachments', 'Reveja os anexos da empresa indisponíveis.');
  company(snapshot.centers.length > 0, 'centers', 'Indique os centros físicos do período.');

  const names = new Set<string>();
  const centerIds = new Set(snapshot.centers.map(center => center.id));
  for (const center of snapshot.centers) {
    const centerCheck = check('CENTER', center.id);
    for (const [field, label] of Object.entries({
      name: 'Nome', address: 'Morada', provinceCode: 'Código da província', municipalityCode: 'Código do município',
      activityCode: 'Código de actividade', phone: 'Telefone', email: 'E-mail válido', instrument: 'Instrumento',
    })) centerCheck(Boolean(center[field as keyof RentCenter]) && (field !== 'email' || email.safeParse(center.email).success),
      field, `${label} do centro em falta.`);
    if (center.name) {
      const key = rentNameKey(center.name);
      centerCheck(!names.has(key), 'name', 'O nome do centro físico está repetido.');
      names.add(key);
    }
  }

  for (const worker of snapshot.workers) {
    const pending = check('WORKER', worker.id);
    const doc = worker.document;
    pending(worker.name, 'name', 'Indique o nome do trabalhador.');
    pending(nif(worker.nif), 'nif', 'Indique o NIF.');
    pending(niss(worker.niss), 'niss', 'Indique o NISS.');
    const admission = worker.admissionDate;
    const birth = worker.birthDate;
    const termination = worker.terminationDate;
    pending(validDate(birth) && birth <= today && (!validDate(admission) || birth <= admission),
      'birthDate', 'Indique uma data de nascimento válida.');
    pending(validDate(admission) && admission <= snapshot.period.end && admission <= today,
      'admissionDate', 'Indique uma admissão válida no período declarado.');
    pending(!termination || (validDate(termination) && (!validDate(admission) || termination >= admission)),
      'terminationDate', 'A saída deve ser uma data válida e igual ou posterior à admissão.');
    pending(worker.address, 'address', 'Indique a morada.');
    for (const [field, label] of Object.entries({
      nationalityCode: 'nacionalidade', genderCode: 'género', maritalStatusCode: 'estado civil',
      educationCode: 'escolaridade', categoryCode: 'categoria', employmentStatusCode: 'situação profissional', functionCode: 'função',
    })) pending(worker[field as keyof RentWorker], field, `Indique o código de ${label}.`);
    pending(typeof worker.angolanNationality === 'boolean', 'angolanNationality', 'Confirme se a nacionalidade é angolana.');
    if (worker.angolanNationality) {
      pending(worker.provinceCode, 'provinceCode', 'Indique o código da província.');
      pending(worker.municipalityCode, 'municipalityCode', 'Indique o código do município.');
    }
    pending(doc?.kind && documentKinds.includes(doc.kind) && doc.code && doc.number,
      'document', 'Preencha o tipo, o código e o número do documento.');
    pending(validDate(doc?.issuedOn) && doc.issuedOn <= today, 'document.issuedOn', 'Indique uma emissão válida e sem data futura.');
    pending(validDate(doc?.expiresOn) && (!validDate(doc?.issuedOn) || doc.expiresOn >= doc.issuedOn),
      'document.expiresOn', 'Indique uma validade igual ou posterior à emissão.');
    if (doc?.kind === 'PASSPORT') {
      pending(doc.visaNumber, 'document.visaNumber', 'Indique o número do visto de trabalho.');
      pending(worker.attachments.some(item => item.kind === 'WORK_VISA' && item.versionId), 'attachments.visa', 'Associe a cópia do visto.');
    }
    pending(worker.attachments.some(item => item.kind === 'IDENTITY' && item.versionId), 'attachments.identity',
      'Associe a cópia do documento de identificação.');
    pending(worker.attachments.every(item => item.versionId), 'attachments', 'Reveja os anexos do trabalhador indisponíveis.');
    pending(worker.centerId && centerIds.has(worker.centerId), 'centerId', 'Atribua um centro físico desta preparação.');
    pending(amount.safeParse(worker.contractSalary).success, 'contractSalary', 'Indique o salário contratual em vigor na data de referência.');
    pending(!worker.contractSalary || worker.contractSalary === worker.historicalSalary || worker.contractSalaryEvidence,
      'contractSalaryEvidence', 'Fundamente o salário contratual introduzido sem valor histórico coincidente.');
    pending(amount.safeParse(worker.totalRemuneration).success && worker.totalConfirmed === true,
      'totalRemuneration', 'Indique e confirme a remuneração total separadamente.');
  }
  return issues;
}

export function requireRentPackage(snapshot: RentSnapshot, pending: RentPending[], reviewedHash: string | undefined, today: string) {
  if (today <= snapshot.period.end) throw new ConflictError('O pacote exige um período anual concluído.');
  if (pending.length) throw new ConflictError('Resolva as pendências da preparação anual.');
  requireRentReview(snapshot, reviewedHash);
}

export function requireRentReview(snapshot: RentSnapshot, reviewedHash: string | undefined) {
  if (reviewedHash !== hash(snapshot)) throw new ConflictError('Reveja a empresa no INEFOP, os centros, os trabalhadores e os anexos.');
}

export function validateRentDelivery(period: RentSnapshot['period'], deliveredOn: string, today: string) {
  if (deliveredOn < period.end || deliveredOn > today)
    throw new ValidationError('A data de entrega deve situar-se entre o fim do período e hoje.');
}
