import { z } from 'zod';
import { ConflictError, ValidationError } from '../../../shared/errors/app.error';

const dayMs = 86_400_000;
const text = (min: number, max: number) => z.string().trim().min(min).max(max)
  .refine(value => !/[\u0000-\u0009\u000b\u000c\u000e-\u001f\u007f\ufffe\uffff]/u.test(value), 'Use texto sem caracteres de controlo.')
  .transform(value => value.replace(/\r\n?/g, '\n'));
const formatDate = (date: Date) => date.toISOString().slice(0, 10);
function parseDate(value: string) {
  const date = new Date(`${value}T00:00:00Z`);
  if (!/^(?!0000)\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(date.getTime()) || formatDate(date) !== value)
    throw new ValidationError('Indique uma data civil válida.');
  return date;
}
export const dateField = z.string().refine(value => {
  try { parseDate(value); return true; } catch { return false; }
}, 'Indique uma data civil válida.');
export const deliveryMethods = ['RECEIPT', 'WITNESSES', 'REGISTERED_MAIL', 'CORPORATE_EMAIL'] as const;
export const documentKinds = ['NOTICE', 'SUMMONS', 'MINUTES', 'DECISION'] as const;
export type DocumentKind = typeof documentKinds[number];
export type CaseStatus = 'PREPARATION' | 'SUMMONS_DELIVERED' | 'INTERVIEW_RECORDED' | 'DECISION_RECORDED' |
  'COMMUNICATION_COMPLETED' | 'ARCHIVED';

export const summonsSchema = z.object({
  deliveryOn: dateField, interviewOn: dateField, interviewTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
  location: text(1, 200), method: z.enum(deliveryMethods),
}).strict();
export const preparationSchema = z.object({
  factsOn: dateField, knownOn: dateField, facts: text(10, 10000), qualification: text(3, 4000),
  holidays: z.array(dateField).max(400), calendarConfirmed: z.literal(true), vacationConfirmed: z.literal(true),
  summons: summonsSchema.optional(),
}).strict();
export const openSchema = preparationSchema.extend({ employeeId: z.string().uuid(), openedOn: dateField.optional() });
export const interviewSchema = z.object({
  heldOn: dateField, defense: text(10, 10000), evidence: text(10, 10000), participants: text(3, 4000),
  minutesWritten: z.literal(true), minutesSigned: z.literal(true),
}).strict();
export const interviewNoteSchema = z.object({
  occurredOn: dateField, outcome: z.enum(['ABSENT', 'ADJOURNED']), notes: text(3, 4000),
}).strict();
export const decisionSchema = z.object({
  decidedOn: dateField, provenFacts: text(3, 10000), reasoning: text(3, 10000),
  outcome: text(3, 5000), responsible: text(3, 200),
}).strict();
export const communicationSchema = z.object({
  communicatedOn: dateField, method: z.enum(deliveryMethods), evidence: text(3, 5000),
  unionReview: z.discriminatedUnion('status', [
    z.object({ status: z.literal('NOT_APPLICABLE'), reason: text(3, 3000) }).strict(),
    z.object({ status: z.literal('SENT'), sentOn: dateField, evidence: text(3, 5000) }).strict(),
  ]),
}).strict();
export const archiveSchema = z.object({ reason: text(10, 5000) }).strict();

export type Preparation = z.infer<typeof preparationSchema>;
export type Summons = z.infer<typeof summonsSchema>;
export type Interview = z.infer<typeof interviewSchema>;
export type InterviewNote = z.infer<typeof interviewNoteSchema>;
export type Decision = z.infer<typeof decisionSchema>;
export type Communication = z.infer<typeof communicationSchema>;
export type Confirmed<T> = T & { actorId: number; recordedAt: string };
export interface CaseData {
  openedOn: string;
  preparation: Confirmed<Preparation>;
  delivery?: Confirmed<Summons & { vacationConfirmed: true }>;
  interview?: Confirmed<Interview>;
  interviewNotes: Confirmed<InterviewNote>[];
  decision?: Confirmed<Decision>;
  communication?: Confirmed<Communication>;
  archive?: Confirmed<z.infer<typeof archiveSchema>>;
}

function addCivilDays(value: string, days: number) {
  return formatDate(new Date(parseDate(value).getTime() + dayMs * days));
}

function businessDay(date: Date, holidays: ReadonlySet<string>) {
  const day = date.getUTCDay();
  return day >= 1 && day <= 5 && !holidays.has(formatDate(date));
}

export function addDisciplinaryBusinessDays(startOn: string, days: number, holidays: readonly string[]) {
  if (!Number.isInteger(days) || days < 0 || days > 60)
    throw new ValidationError('O calendário aceita entre 0 e 60 dias úteis.');
  const excluded = new Set(holidays);
  for (const date of excluded) parseDate(date);
  const cursor = parseDate(startOn);
  for (let remaining = days; remaining > 0; ) {
    cursor.setUTCDate(cursor.getUTCDate() + 1);
    if (businessDay(cursor, excluded)) remaining--;
  }
  return formatDate(cursor);
}

function anniversary(value: string) {
  const date = parseDate(value);
  const day = date.getUTCDate();
  date.setUTCFullYear(date.getUTCFullYear() + 1);
  if (date.getUTCDate() !== day) date.setUTCDate(0);
  return formatDate(date);
}

export function assertOpening(preparation: Preparation, openedOn: string, today: string) {
  if (preparation.factsOn > preparation.knownOn || preparation.knownOn > today || openedOn < preparation.knownOn || openedOn > today)
    throw new ValidationError('As datas dos factos, do conhecimento e da abertura devem respeitar a sua ordem e a data actual.');
  if (today > anniversary(preparation.factsOn))
    throw new ConflictError('Factos com mais de um ano exigem tratamento separado.');
  assertInstigationDeadline(preparation, openedOn);
  if (preparation.summons) assertSummons(preparation, preparation.summons, openedOn);
}

function assertInstigationDeadline(preparation: Preparation, date: string) {
  if (date > anniversary(preparation.factsOn) || date > addDisciplinaryBusinessDays(preparation.knownOn, 22, preparation.holidays))
    throw new ConflictError('O prazo de instauração termina no primeiro dos limites de 22 dias úteis e de um ano.');
}

export function assertSummons(preparation: Preparation, summons: Summons, openedOn: string) {
  if (summons.deliveryOn < openedOn) throw new ValidationError('A entrega não pode anteceder a abertura.');
  assertInstigationDeadline(preparation, summons.deliveryOn);
  assertInterviewDate(preparation, summons.deliveryOn, summons.interviewOn);
}

export function assertInterviewDate(preparation: Preparation, deliveryOn: string, interviewOn: string) {
  const from = addDisciplinaryBusinessDays(deliveryOn, 5, preparation.holidays);
  const until = addDisciplinaryBusinessDays(deliveryOn, 10, preparation.holidays);
  if (interviewOn < from || interviewOn > until || !businessDay(parseDate(interviewOn), new Set(preparation.holidays)))
    throw new ValidationError('A entrevista deve ocorrer do 5.º ao 10.º dia útil após a entrega.');
}

export function assertDecisionDate(preparation: Preparation, interviewOn: string, date: string, today: string) {
  if (date > today || date <= addDisciplinaryBusinessDays(interviewOn, 3, preparation.holidays) ||
      date > addCivilDays(interviewOn, 30))
    throw new ValidationError('A decisão deve ser posterior ao 3.º dia útil, até 30 dias após a entrevista e sem data futura.');
}

export function assertCommunicationDate(decisionOn: string, communication: Communication, today: string) {
  const until = addCivilDays(decisionOn, 5);
  if (communication.communicatedOn < decisionOn || communication.communicatedOn > until || communication.communicatedOn > today)
    throw new ValidationError('A comunicação deve ocorrer entre a decisão e o quinto dia seguinte, sem data futura.');
  const review = communication.unionReview;
  if (review.status === 'SENT' && (review.sentOn < communication.communicatedOn || review.sentOn > until || review.sentOn > today))
    throw new ValidationError('A cópia à representação deve ser enviada após ou no próprio dia da comunicação e dentro do mesmo prazo.');
}

export function assertVersion(status: CaseStatus, version: number, expectedVersion: number, allowed: readonly CaseStatus[]) {
  if (version !== expectedVersion) throw new ConflictError('O processo foi alterado. Recarregue a versão actual.');
  if (!allowed.includes(status)) throw new ConflictError('A operação não está disponível nesta fase do processo disciplinar.');
}
