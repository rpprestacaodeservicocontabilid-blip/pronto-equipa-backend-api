import {
  addDisciplinaryBusinessDays, assertCommunicationDate, assertDecisionDate, assertInterviewDate,
  assertOpening, assertVersion, preparationSchema, type CaseData,
} from '../../modules/disciplinary/domain/disciplinary-case';
import { disciplinaryDocument } from '../../modules/disciplinary/domain/disciplinary-documents';
import { renderFormalDocument } from '../../shared/infrastructure/documents/formal-document';
import { strFromU8, unzipSync } from 'fflate';

const preparation = preparationSchema.parse({
  factsOn: '2026-11-02', knownOn: '2026-11-03', facts: 'Descrição detalhada da ocorrência.',
  qualification: 'Qualificação para apreciação', holidays: ['2026-11-05'], calendarConfirmed: true, vacationConfirmed: true,
});

test('conta dias úteis após o inicial e exclui o feriado guardado', () => {
  expect(addDisciplinaryBusinessDays('2026-11-04', 5, preparation.holidays)).toBe('2026-11-12');
  expect(addDisciplinaryBusinessDays('2026-11-07', 0, [])).toBe('2026-11-07');
  expect(() => addDisciplinaryBusinessDays('2026-11-07', 61, [])).toThrow(/60/);
  expect(() => addDisciplinaryBusinessDays('2026-02-29', 1, [])).toThrow(/data/);
  expect(() => assertInterviewDate(preparation, '2026-11-04', '2026-11-11')).toThrow(/5.º/);
  expect(() => assertInterviewDate(preparation, '2026-11-04', '2026-11-14')).toThrow(/5.º/);
  expect(() => assertInterviewDate(preparation, '2026-11-04', '2026-11-19')).not.toThrow();
});

test('aplica os dois limites de instauração, incluindo o aniversário de 29 de fevereiro', () => {
  const lateKnowledge = { ...preparation, factsOn: '2024-02-29', knownOn: '2025-02-26', holidays: [] };
  expect(() => assertOpening(lateKnowledge, '2025-02-28', '2025-02-28')).not.toThrow();
  expect(() => assertOpening(lateKnowledge, '2025-02-28', '2025-03-01')).toThrow(/um ano/);
  const deadline = addDisciplinaryBusinessDays(preparation.knownOn, 22, preparation.holidays);
  expect(() => assertOpening(preparation, deadline, '2026-12-31')).not.toThrow();
  expect(() => assertOpening(preparation, '2026-12-10', '2026-12-31')).toThrow(/22 dias/);
  expect(() => assertOpening({ ...preparation, factsOn: '2026-11-04' }, '2026-11-06', '2026-12-01')).toThrow(/ordem/);
});

test('valida decisão após o terceiro dia útil e comunicação até ao quinto dia civil', () => {
  expect(() => assertDecisionDate(preparation, '2026-11-12', '2026-11-17', '2026-12-01')).toThrow(/posterior/);
  expect(() => assertDecisionDate(preparation, '2026-11-12', '2026-11-18', '2026-12-01')).not.toThrow();
  expect(() => assertDecisionDate(preparation, '2026-11-12', '2026-12-13', '2026-12-14')).toThrow(/30 dias/);
  const communication = { communicatedOn: '2026-11-23', method: 'RECEIPT', evidence: 'Recibo assinado',
    unionReview: { status: 'NOT_APPLICABLE', reason: 'Revisto pelo responsável' } } as const;
  expect(() => assertCommunicationDate('2026-11-18', communication, '2026-12-01')).not.toThrow();
  expect(() => assertCommunicationDate('2026-11-18', { ...communication, communicatedOn: '2026-11-24' }, '2026-12-01'))
    .toThrow(/quinto/);
  expect(() => assertCommunicationDate('2026-11-18', { ...communication, unionReview: {
    status: 'SENT', sentOn: '2026-11-24', evidence: 'Prova de envio',
  } }, '2026-12-01')).toThrow(/representação/);
  expect(() => assertVersion('PREPARATION', 2, 1, ['PREPARATION'])).toThrow(/Recarregue/);
});

test('captura convocatória com a fase e os dados necessários e gera Word e PDF', async () => {
  const data: CaseData = { openedOn: '2026-11-03', preparation: { ...preparation, actorId: 1,
    recordedAt: '2026-11-03T09:00:00Z', summons: { deliveryOn: '2026-11-04', interviewOn: '2026-11-12',
      interviewTime: '10:00', location: 'Luanda', method: 'RECEIPT' } }, interviewNotes: [] };
  const input = { data, status: 'PREPARATION', reference: 'DIS-2026-EXEMPLO',
    company: 'Mário & Filhos', employee: 'João da Conceição', today: '2026-11-03' } as const;
  expect(() => disciplinaryDocument(input, 'DECISION')).toThrow(/fase/);
  const packet = disciplinaryDocument(input, 'SUMMONS');
  const word = unzipSync(await renderFormalDocument(packet, 'DOCX'));
  expect(strFromU8(word['word/document.xml'])).toContain('Mário &amp; Filhos');
  expect(strFromU8(word['word/document.xml'])).toContain('12/11/2026, às 10:00');
  expect(Buffer.from(await renderFormalDocument(packet, 'PDF')).subarray(0, 5).toString()).toBe('%PDF-');
});

test('usa o conteúdo registado nos modelos e mantém a decisão independente do modelo de despedimento', async () => {
  const occurrence = 'Factos do processo para conferência & revisão.';
  const data: CaseData = {
    openedOn: '2026-11-03', preparation: { ...preparation, facts: occurrence, actorId: 1, recordedAt: '2026-11-03T09:00:00Z' },
    interviewNotes: [],
    interview: { heldOn: '2026-11-12', participants: 'Representante e trabalhador', defense: 'Defesa apresentada na entrevista.',
      evidence: 'Registos apresentados para apreciação.', minutesWritten: true, minutesSigned: true,
      actorId: 1, recordedAt: '2026-11-12T10:00:00Z' },
    decision: { decidedOn: '2026-11-18', provenFacts: 'Facto confirmado na instrução.', reasoning: 'Fundamentação registada.',
      outcome: 'Arquivar após apreciação da defesa.', responsible: 'Responsável designado', actorId: 1, recordedAt: '2026-11-18T10:00:00Z' },
  };
  const input = { data, reference: 'DIS-2026-QA', company: 'Empresa de teste', companyNif: '0000000001',
    employee: 'Trabalhador de teste', employeeNumber: 'RH-123', today: '2026-11-18' };
  const notice = disciplinaryDocument({ ...input, status: 'PREPARATION' }, 'NOTICE');
  expect(notice.sections?.[0].paragraphs).toContain(occurrence);
  expect(notice.body).toContain('N.º mecanográfico RH-123');
  const minutes = disciplinaryDocument({ ...input, status: 'INTERVIEW_RECORDED' }, 'MINUTES');
  expect(minutes.sections?.map(section => section.heading)).toContain('Audição e defesa do trabalhador');
  const packet = disciplinaryDocument({ ...input, status: 'DECISION_RECORDED' }, 'DECISION');
  const word = strFromU8(unzipSync(await renderFormalDocument(packet, 'DOCX'))['word/document.xml']);
  expect(word).toContain('Arquivar após apreciação da defesa.');
  expect(word).toContain('Responsável designado');
  expect(word).not.toMatch(/justa causa|despedimento|\{\{/i);
});
