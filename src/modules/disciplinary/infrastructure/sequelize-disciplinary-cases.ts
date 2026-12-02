import { randomUUID } from 'crypto';
import { Transaction } from 'sequelize';
import { ConflictError, NotFoundError, ValidationError } from '../../../shared/errors/app.error';
import { businessDate } from '../../../shared/utils/business-date';
import { lockAbsenceSchedule, withAbsenceTenant } from '../../attendance/infrastructure/persistence/repositories/sequelize-absence.repository';
import { EmployeeModel } from '../../employees/infrastructure/persistence/models/employee.model';
import { APPROVED_LEAVE_STATUSES } from '../../leave/domain/value-objects/leave-status.vo';
import { findLeaveConflict } from '../../leave/infrastructure/persistence/repositories/leave-conflict-query';
import { CompanyModel } from '../../tenancy/infrastructure/persistence/models/company.model';
import { assertCompanyAdministrator } from '../../tenancy/infrastructure/persistence/readers/company-administrator';
import {
  assertCommunicationDate, assertDecisionDate, assertInterviewDate, assertOpening, assertSummons, assertVersion,
  type CaseData, type CaseStatus, type Communication, type Decision, type DocumentKind,
  type Interview, type InterviewNote, type Preparation, type Summons,
} from '../domain/disciplinary-case';
import { disciplinaryDocument } from '../domain/disciplinary-documents';
import { DisciplinaryCaseModel, DisciplinaryDocumentModel, DisciplinaryRevisionModel } from './disciplinary-models';

const preparationOnly = ['PREPARATION'] as const;
const duringInterview = ['SUMMONS_DELIVERED'] as const;
const summaryFields = ['id', 'reference', 'employeeId', 'status', 'version', 'createdAt', 'updatedAt'];
const documentFields = ['id', 'kind', 'caseVersion', 'createdAt', 'createdBy'];

export class SequelizeDisciplinaryCases {
  constructor(private readonly now: () => Date = () => new Date()) {}

  async list(companyId: number, page: number, limit: number, employeeId?: string) {
    return withAbsenceTenant(companyId, transaction => DisciplinaryCaseModel.findAndCountAll({
      where: { companyId, ...(employeeId && { employeeId }) }, attributes: summaryFields,
      limit, offset: (page - 1) * limit, order: [['createdAt', 'DESC'], ['id', 'DESC']], transaction,
    }));
  }

  async get(companyId: number, id: string) {
    return withAbsenceTenant(companyId, async transaction => {
      const row = await this.find(companyId, id, transaction);
      const documents = await DisciplinaryDocumentModel.findAll({
        where: { companyId, caseId: id }, attributes: documentFields, order: [['caseVersion', 'ASC'], ['kind', 'ASC']], transaction,
      });
      return { ...row.toJSON(), documents };
    });
  }

  async open(companyId: number, actorId: number, input: Preparation & { employeeId: string; openedOn?: string }) {
    const time = this.now();
    const { employeeId, openedOn = businessDate(time), ...details } = input;
    const preparation = this.preparation(details, actorId, time);
    assertOpening(preparation, openedOn, businessDate(time));
    return withAbsenceTenant(companyId, async transaction => {
      await lockAbsenceSchedule(companyId, transaction);
      await this.assertAvailable(companyId, employeeId, openedOn, transaction);
      const id = randomUUID();
      const row = await DisciplinaryCaseModel.create({
        id, companyId, employeeId, reference: `DIS-${openedOn.slice(0, 4)}-${id.toUpperCase()}`,
        status: 'PREPARATION', version: 1, data: { openedOn, preparation, interviewNotes: [] },
      }, { transaction });
      await this.preserve(row, actorId, time, transaction);
      return row;
    });
  }

  edit(companyId: number, actorId: number, id: string, version: number, input: Preparation) {
    return this.change(companyId, actorId, id, version, preparationOnly, 'PREPARATION', async (row, transaction, time) => {
      const preparation = this.preparation(input, actorId, time);
      assertOpening(preparation, row.data.openedOn, businessDate(time));
      await this.assertAvailable(companyId, row.employeeId, row.data.openedOn, transaction);
      return { ...row.data, preparation };
    }, true);
  }

  deliver(companyId: number, actorId: number, id: string, version: number, input: Summons & { vacationConfirmed: true }) {
    return this.change(companyId, actorId, id, version, preparationOnly, 'SUMMONS_DELIVERED', async (row, transaction, time) => {
      if (input.deliveryOn > businessDate(time)) throw new ValidationError('A entrega da convocatória não pode ser futura.');
      assertSummons(row.data.preparation, input, row.data.openedOn);
      await this.assertAvailable(companyId, row.employeeId, input.deliveryOn, transaction);
      return { ...row.data, delivery: { ...input, actorId, recordedAt: time.toISOString() } };
    }, true);
  }

  interviewNote(companyId: number, actorId: number, id: string, version: number, input: InterviewNote) {
    return this.change(companyId, actorId, id, version, duringInterview, 'SUMMONS_DELIVERED', (row, _transaction, time) => {
      if (!row.data.delivery || input.occurredOn < row.data.delivery.deliveryOn || input.occurredOn > businessDate(time))
        throw new ValidationError('A ocorrência deve ter data entre a entrega da convocatória e hoje.');
      return { ...row.data, interviewNotes: [...row.data.interviewNotes, { ...input, actorId, recordedAt: time.toISOString() }] };
    });
  }

  interview(companyId: number, actorId: number, id: string, version: number, input: Interview) {
    return this.change(companyId, actorId, id, version, duringInterview, 'INTERVIEW_RECORDED', (row, _transaction, time) => {
      if (!row.data.delivery) throw new ConflictError('Falta o registo da entrega da convocatória.');
      if (input.heldOn > businessDate(time)) throw new ValidationError('A entrevista realizada não pode ter data futura.');
      assertInterviewDate(row.data.preparation, row.data.delivery.deliveryOn, input.heldOn);
      return { ...row.data, interview: { ...input, actorId, recordedAt: time.toISOString() } };
    });
  }

  decide(companyId: number, actorId: number, id: string, version: number, input: Decision) {
    return this.change(companyId, actorId, id, version, ['INTERVIEW_RECORDED'], 'DECISION_RECORDED', async (row, transaction, time) => {
      await assertCompanyAdministrator(companyId, actorId, transaction);
      if (!row.data.interview) throw new ConflictError('Falta o registo da entrevista.');
      assertDecisionDate(row.data.preparation, row.data.interview.heldOn, input.decidedOn, businessDate(time));
      return { ...row.data, decision: { ...input, actorId, recordedAt: time.toISOString() } };
    });
  }

  communicate(companyId: number, actorId: number, id: string, version: number, input: Communication) {
    return this.change(companyId, actorId, id, version, ['DECISION_RECORDED'], 'COMMUNICATION_COMPLETED', (row, _transaction, time) => {
      if (!row.data.decision) throw new ConflictError('Falta o registo da decisão.');
      assertCommunicationDate(row.data.decision.decidedOn, input, businessDate(time));
      return { ...row.data, communication: { ...input, actorId, recordedAt: time.toISOString() } };
    });
  }

  archive(companyId: number, actorId: number, id: string, version: number, reason: string) {
    return this.change(companyId, actorId, id, version, ['PREPARATION', 'SUMMONS_DELIVERED', 'INTERVIEW_RECORDED'], 'ARCHIVED',
      (row, _transaction, time) => ({ ...row.data, archive: { reason, actorId, recordedAt: time.toISOString() } }));
  }

  captureDocument(companyId: number, actorId: number, id: string, version: number, kind: DocumentKind) {
    return withAbsenceTenant(companyId, async transaction => {
      const row = await this.find(companyId, id, transaction, true);
      assertVersion(row.status, row.version, version, [row.status]);
      const where = { companyId, caseId: id, caseVersion: version, kind };
      const existing = await DisciplinaryDocumentModel.findOne({ where, attributes: documentFields, transaction });
      if (existing) return existing;
      const [employee, company] = await Promise.all([
        EmployeeModel.findOne({ where: { companyId, id: row.employeeId }, transaction }),
        CompanyModel.findByPk(companyId, { transaction }),
      ]);
      if (!employee || !company) throw new ConflictError('Falta a identificação da empresa ou do trabalhador.');
      const snapshot = disciplinaryDocument({
        data: row.data, status: row.status, reference: row.reference,
        company: company.name, companyNif: company.nif, companyAddress: company.profile?.address,
        municipality: company.profile?.municipality,
        employee: [employee.firstName, employee.lastName].join(' ').trim(),
        employeeNumber: employee.employeeNumber, jobTitle: employee.jobTitle, today: businessDate(this.now()),
      }, kind);
      const created = await DisciplinaryDocumentModel.create({
        ...where, id: randomUUID(), createdBy: actorId, snapshot,
      }, { transaction });
      return { id: created.id, kind, caseVersion: version, createdAt: created.createdAt, createdBy: actorId };
    });
  }

  async document(companyId: number, id: string, documentId: string) {
    return withAbsenceTenant(companyId, async transaction => {
      const result = await DisciplinaryDocumentModel.findOne({ where: { companyId, caseId: id, id: documentId }, transaction });
      if (!result) throw new NotFoundError('Documento disciplinar');
      return result;
    });
  }

  revisions(companyId: number, id: string, page: number, limit: number) {
    return withAbsenceTenant(companyId, async transaction => {
      await this.find(companyId, id, transaction);
      return DisciplinaryRevisionModel.findAndCountAll({ where: { companyId, caseId: id },
        order: [['caseVersion', 'DESC']], offset: (page - 1) * limit, limit, transaction });
    });
  }

  private async change(companyId: number, actorId: number, id: string, expectedVersion: number, allowed: readonly CaseStatus[],
    status: CaseStatus, change: (row: DisciplinaryCaseModel, transaction: Transaction, time: Date) => Promise<CaseData> | CaseData,
    schedule = false) {
    return withAbsenceTenant(companyId, async transaction => {
      if (schedule) await lockAbsenceSchedule(companyId, transaction);
      const row = await this.find(companyId, id, transaction, true);
      assertVersion(row.status, row.version, expectedVersion, allowed);
      const time = this.now();
      const data = await change(row, transaction, time);
      const [updated] = await DisciplinaryCaseModel.update({ status, version: expectedVersion + 1, data },
        { where: { companyId, id, version: expectedVersion }, transaction });
      if (!updated) throw new ConflictError('O processo foi alterado. Recarregue a versão actual.');
      const current = await this.find(companyId, id, transaction);
      await this.preserve(current, actorId, time, transaction);
      return current;
    });
  }

  private preserve(row: DisciplinaryCaseModel, actorId: number, createdAt: Date, transaction: Transaction) {
    return DisciplinaryRevisionModel.create({ companyId: row.companyId, caseId: row.id, caseVersion: row.version,
      status: row.status, actorId, snapshot: row.data, createdAt }, { transaction });
  }

  private async find(companyId: number, id: string, transaction: Transaction, lock = false) {
    const row = await DisciplinaryCaseModel.findOne({
      where: { companyId, id }, transaction, ...(lock ? { lock: transaction.LOCK.UPDATE } : {}),
    });
    if (!row) throw new NotFoundError('Processo disciplinar');
    return row;
  }

  private preparation(input: Preparation, actorId: number, time: Date) {
    return { ...input, holidays: [...new Set(input.holidays)].sort(), actorId, recordedAt: time.toISOString() };
  }

  private async assertAvailable(companyId: number, employeeId: string, date: string, transaction: Transaction) {
    const employee = await EmployeeModel.findOne({ where: { companyId, id: employeeId },
      transaction, lock: transaction.LOCK.UPDATE });
    if (!employee) throw new NotFoundError('Trabalhador da empresa');
    if (employee.archivedAt) throw new ConflictError('O trabalhador está arquivado.');
    const conflict = await findLeaveConflict({ companyId, employeeId, startDate: date, endDate: date,
      leaveType: 'ANNUAL', statuses: APPROVED_LEAVE_STATUSES, transaction });
    if (conflict) throw new ConflictError('A instauração durante férias aprovadas está bloqueada.');
  }
}
