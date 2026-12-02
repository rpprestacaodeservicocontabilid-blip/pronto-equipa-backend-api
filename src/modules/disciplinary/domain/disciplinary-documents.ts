import { ConflictError } from '../../../shared/errors/app.error';
import type { FormalDocument } from '../../../shared/infrastructure/documents/formal-document';
import type { CaseData, CaseStatus, DocumentKind } from './disciplinary-case';

const phases: Record<DocumentKind, readonly CaseStatus[]> = {
  NOTICE: ['PREPARATION'],
  SUMMONS: ['PREPARATION', 'SUMMONS_DELIVERED'],
  MINUTES: ['INTERVIEW_RECORDED', 'DECISION_RECORDED', 'COMMUNICATION_COMPLETED'],
  DECISION: ['DECISION_RECORDED', 'COMMUNICATION_COMPLETED'],
};

interface DisciplinaryDocumentInput {
  data: CaseData;
  status: CaseStatus;
  reference: string;
  company: string;
  employee: string;
  today: string;
  companyNif?: string | null;
  companyAddress?: string | null;
  municipality?: string | null;
  employeeNumber?: string | null;
  jobTitle?: string | null;
}

export function disciplinaryDocument(input: DisciplinaryDocumentInput, kind: DocumentKind): FormalDocument {
  if (!phases[kind].includes(input.status)) throw new ConflictError('O documento não pode ser criado nesta fase.');
  const { data, reference, company, employee, today } = input;
  const civil = (value: string) => value.split('-').reverse().join('/');
  const identification = [
    `Entidade empregadora ${company}`,
    input.companyNif && `NIF ${input.companyNif}`,
    input.companyAddress,
    `Processo ${reference}`,
    `Trabalhador ${employee}`,
    input.employeeNumber && `N.º mecanográfico ${input.employeeNumber}`,
    input.jobTitle && `Função ${input.jobTitle}`,
  ];
  const body = identification.filter((line): line is string => Boolean(line));
  const place = input.municipality ? `${input.municipality}, ${civil(today)}` : civil(today);
  const signature = ['Representante da entidade empregadora', 'Trabalhador · Tomada de conhecimento'];
  const layout = { body, place, signature, signatureLines: true };
  const section = (heading: string, ...paragraphs: string[]) => ({ heading, paragraphs });
  const facts = section('Factos indicados', `Data indicada ${civil(data.preparation.factsOn)}`, data.preparation.facts);
  const qualification = section('Enquadramento indicado', data.preparation.qualification);
  if (kind === 'NOTICE') return {
    ...layout, title: 'Aviso prévio para tomada de conhecimento',
    sections: [facts, qualification, section('Comunicação preventiva',
      'A entidade empregadora comunica a ocorrência indicada e solicita ao trabalhador que tome conhecimento e apresente os esclarecimentos que considere pertinentes.')],
  };
  const appointment = data.delivery ?? data.preparation.summons;
  if (kind === 'SUMMONS' && appointment) return {
    ...layout, title: 'Nota de culpa e convocatória para entrevista disciplinar',
    sections: [
      section('Entrevista disciplinar', `Entrevista em ${civil(appointment.interviewOn)}, às ${appointment.interviewTime}, em ${appointment.location}.`,
        `${data.delivery ? 'Entrega registada' : 'Entrega prevista'} em ${civil(appointment.deliveryOn)}.`),
      facts,
      qualification,
      section('Defesa e contraditório', 'O trabalhador pode consultar o processo e fazer-se acompanhar de uma pessoa da sua confiança e de até três testemunhas.'),
    ],
  };
  const interview = data.interview;
  if (kind === 'MINUTES' && interview) return {
    ...layout, title: 'Ata de entrevista disciplinar',
    sections: [
      section('Entrevista realizada', civil(interview.heldOn),
        ...(data.delivery ? [`Convocatória entregue em ${civil(data.delivery.deliveryOn)}.`] : [])),
      section('Participantes', interview.participants),
      section('Audição e defesa do trabalhador', interview.defense),
      section('Depoimentos e provas', interview.evidence),
    ],
    signature: ['Representante da entidade empregadora', 'Trabalhador', 'Acompanhante ou testemunhas, quando aplicável'],
  };
  const decision = data.decision;
  if (kind === 'DECISION' && decision && interview) return {
    ...layout, title: 'Comunicação de decisão disciplinar',
    body: [...body, `Decisão registada em ${civil(decision.decidedOn)}`],
    sections: [
      section('Factos provados', decision.provenFacts),
      section('Defesa e provas apreciadas', `Entrevista realizada em ${civil(interview.heldOn)}.`, interview.defense, interview.evidence),
      section('Fundamentação', decision.reasoning),
      section('Decisão registada', decision.outcome),
      ...(data.communication ? [section('Comunicação registada', civil(data.communication.communicatedOn))] : []),
    ],
    signature: [`Responsável pela decisão · ${decision.responsible}`, signature[1]],
  };
  throw new ConflictError('Faltam dados desta fase para gerar o documento.');
}
