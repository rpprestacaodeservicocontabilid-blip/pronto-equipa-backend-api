import { randomUUID } from 'node:crypto';
import { Op, QueryTypes, Transaction } from 'sequelize';
import { sequelize } from '../../../../../infra/database';
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from '../../../../../shared/errors/app.error';
import { businessDate } from '../../../../../shared/utils/business-date';
import { DocumentModel } from '../../../../documents/infrastructure/persistence/models/documents.models';
import { EmployeeModel } from '../../../../employees/infrastructure/persistence/models/employee.model';
import { APPROVED_LEAVE_STATUSES } from '../../../../leave/domain/value-objects/leave-status.vo';
import { findLeaveConflict } from '../../../../leave/infrastructure/persistence/repositories/leave-conflict-query';
import { PayrollPeriodModel, PayrollRunModel } from '../../../../payroll/infrastructure/persistence/models/payroll.models';
import { hash } from '../../../../payroll/domain/payroll-result';
import { CompanyModel } from '../../../../tenancy/infrastructure/persistence/models/company.model';
import {
  AbsenceConference, AbsenceFields, LossTerms, absenceExcess, compatibleLossTerms, confirmedMinutes, durationUnits,
} from '../../../domain/absence';
import { AttendanceEntityModel } from '../models/attendance-entity.model';

const activeStatuses = ['PENDING', 'APPROVED'];
const overlap = (startDate: string, endDate: string) => ({
  periodStart: { [Op.lte]: endDate }, periodEnd: { [Op.gte]: startDate },
});

export function withAbsenceTenant<T>(companyId: number, run: (transaction: Transaction) => Promise<T>) {
  return sequelize.transaction(async transaction => {
    if (sequelize.getDialect() === 'postgres') {
      await sequelize.query("SELECT set_config('app.current_tenant', :tenant, true)", {
        replacements: { tenant: String(companyId) }, type: QueryTypes.SELECT, transaction,
      });
    }
    return run(transaction);
  });
}

export async function lockAbsenceSchedule(companyId: number, transaction: Transaction) {
  const company = await CompanyModel.findByPk(companyId, {
    attributes: ['id'], transaction, lock: transaction.LOCK.UPDATE,
  });
  if (!company) throw new NotFoundError('Empresa');
}

const view = (row: AttendanceEntityModel) => ({
  id: row.id, employeeId: row.employeeId!, status: row.status, version: row.version,
  ...(row.data as unknown as Omit<AbsenceFields, 'startDate' | 'endDate'>),
  startDate: row.periodStart!, endDate: row.periodEnd!,
});

export async function readMonthlyAbsencePlan(
  companyId: number, employeeId: string, startDate: string, endDate: string, transaction: Transaction,
) {
  const month = startDate.slice(0, 7);
  const last = new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5)), 0)).toISOString().slice(0, 10);
  const rows = await AttendanceEntityModel.findAll({
    where: { companyId, employeeId, type: 'ABSENCE', status: { [Op.in]: activeStatuses },
      ...overlap(`${month}-01`, last >= endDate ? last : endDate) },
    order: [['id', 'ASC']], transaction,
  });
  const reviews = rows.length ? await AttendanceEntityModel.findAll({
    where: { companyId, employeeId, type: 'ABSENCE_CONFERENCE', parentId: rows.map(row => row.id) },
    order: [['version', 'DESC']], transaction,
  }) : [];
  const latest = new Map<string, AttendanceEntityModel>();
  for (const review of reviews) if (!latest.has(review.parentId!)) latest.set(review.parentId!, review);
  let terms: LossTerms | null = null;
  let minutes = 0;
  const records = rows.map(row => {
    const absence = view(row);
    const review = latest.get(row.id);
    if (row.status !== 'APPROVED' || !review || review.data.absenceVersion !== row.version ||
        review.data.effect !== absence.effect || absence.effect === 'UNCONFIRMED')
      throw new ConflictError(`A falta ${row.id} exige aprovação e conferência salarial actual.`);
    if (absence.effect === 'LOSS') {
      if (startDate !== `${month}-01` || endDate !== last)
        throw new ValidationError('O desconto de faltas exige a execução mensal completa.');
      const confirmed = review.data.conference as AbsenceConference;
      if (confirmed.effect !== 'LOSS') throw new ConflictError('Conferência salarial incompatível.');
      if (terms) compatibleLossTerms(terms, confirmed);
      else {
        const { effect: _effect, foundation: _foundation, ...schedule } = confirmed;
        terms = schedule;
      }
      minutes += confirmedMinutes(absence, confirmed);
    }
    return { absenceId: row.id, absenceVersion: row.version, startDate: absence.startDate, endDate: absence.endDate, conferenceId: review.id,
      conferenceVersion: review.version, evidence: review.data };
  });
  const signature = hash({ companyId, employeeId, month, records });
  return { month, signature, minutes, terms: terms as LossTerms | null, records };
}

export type AbsenceRecordInput = Omit<AbsenceFields, 'effect'> & { effect?: AbsenceFields['effect'] };

export class SequelizeAbsenceRepository {
  async list(companyId: number, filter: { employeeId?: string; page: number; limit: number }) {
    return withAbsenceTenant(companyId, async transaction => {
      const result = await AttendanceEntityModel.findAndCountAll({
        where: { companyId, type: 'ABSENCE', ...(filter.employeeId ? { employeeId: filter.employeeId } : {}) },
        order: [['periodStart', 'DESC'], ['id', 'ASC']], limit: filter.limit,
        offset: (filter.page - 1) * filter.limit, transaction,
      });
      return { items: result.rows.map(view), total: result.count };
    });
  }

  async history(companyId: number, id: string) {
    return withAbsenceTenant(companyId, async transaction => {
      const absence = await this.require(companyId, id, transaction);
      const reviews = await AttendanceEntityModel.findAll({
        where: { companyId, type: 'ABSENCE_CONFERENCE', parentId: id }, order: [['version', 'DESC']], transaction,
      });
      return { absence: view(absence), conferences: reviews.map((row, index) => ({
        id: row.id, version: row.version, reviewedBy: row.createdBy, reviewedAt: row.createdAt,
        current: index === 0 && absence.status === 'APPROVED' && row.data.absenceVersion === absence.version, ...row.data,
      })) };
    });
  }

  async save(companyId: number, actor: number, employeeId: string | null, fields: AbsenceRecordInput,
    existing?: { id: string; version: number }) {
    return this.write(companyId, async transaction => {
      const row = existing ? await this.require(companyId, existing.id, transaction, existing.version) : null;
      if (row && !activeStatuses.includes(row.status)) throw new ConflictError('A falta está encerrada.');
      const employee = await this.employee(companyId, row?.employeeId ?? employeeId!, transaction);
      if (row) await this.assertEditablePeriod(companyId, employee.id, row.periodStart!, row.periodEnd!, transaction);
      await this.assertEditablePeriod(companyId, employee.id, fields.startDate, fields.endDate, transaction);
      const effect = row?.data.effect as AbsenceFields['effect'] | undefined ?? 'UNCONFIRMED';
      if (fields.effect !== undefined && fields.effect !== effect)
        throw new ForbiddenError('Defina o efeito salarial pela operação própria de conferência.');
      await this.validateFields(companyId, employee.id, { ...fields, effect }, transaction);
      const { startDate, endDate, ...fieldsToSave } = fields;
      const data = { ...fieldsToSave, effect };
      const change = { periodStart: startDate, periodEnd: endDate, data, status: 'PENDING' };
      const saved = row ? await row.update({ ...change, version: row.version + 1 }, { transaction }) :
        await AttendanceEntityModel.create({ ...change, id: randomUUID(), companyId, employeeId: employee.id, type: 'ABSENCE',
          version: 1, createdBy: actor }, { transaction });
      if (row) await this.releaseAttendanceLinks(companyId, employee.id, row.id, transaction);
      return view(saved);
    });
  }

  async decide(companyId: number, actor: number, id: string, expectedVersion: number,
    status: 'APPROVED' | 'REJECTED' | 'CANCELLED') {
    return this.write(companyId, async transaction => {
      const row = await this.require(companyId, id, transaction, expectedVersion);
      if (row.status !== 'PENDING' && !(row.status === 'APPROVED' && status === 'CANCELLED'))
        throw new ConflictError('Transição de falta indisponível.');
      await this.assertEditablePeriod(companyId, row.employeeId!, row.periodStart!, row.periodEnd!, transaction);
      if (status === 'APPROVED') {
        if (row.data.qualification === 'UNCLASSIFIED') throw new ValidationError('Qualifique a falta antes de aprovar.');
        await this.assertOutsideLeave(companyId, row.employeeId!, row.periodStart!, row.periodEnd!, transaction);
      }
      await row.update({ status, version: row.version + 1,
        data: { ...row.data, decidedBy: actor, decidedAt: new Date().toISOString() } }, { transaction });
      if (status === 'APPROVED') {
        const occurrences = await AttendanceEntityModel.findAll({
          where: { companyId, employeeId: row.employeeId, type: 'OCCURRENCE', status: 'PENDING',
            workDate: { [Op.between]: [row.periodStart!, row.periodEnd!] } }, transaction,
        });
        for (const occurrence of occurrences.filter(item => item.data.occurrenceType === 'ABSENCE_UNCLASSIFIED')) {
          await occurrence.update({ status: 'CLASSIFIED', version: occurrence.version + 1,
            data: { ...occurrence.data, absenceId: row.id } }, { transaction });
        }
      } else if (status === 'CANCELLED') await this.releaseAttendanceLinks(companyId, row.employeeId!, row.id, transaction);
      return view(row);
    });
  }

  async setEffect(companyId: number, actor: number, id: string, expectedVersion: number, effect: AbsenceFields['effect']) {
    return this.write(companyId, async transaction => {
      const row = await this.require(companyId, id, transaction, expectedVersion);
      if (!activeStatuses.includes(row.status)) throw new ConflictError('A falta está encerrada.');
      await this.assertEditablePeriod(companyId, row.employeeId!, row.periodStart!, row.periodEnd!, transaction);
      if (row.data.effect === effect) return view(row);
      return view(await row.update({ version: row.version + 1, data: { ...row.data, effect,
        effectSetBy: actor, effectSetAt: new Date().toISOString() } }, { transaction }));
    });
  }

  async confirm(companyId: number, actor: number, id: string, expectedVersion: number, conference: AbsenceConference) {
    return this.write(companyId, async transaction => {
      const row = await this.require(companyId, id, transaction, expectedVersion);
      const absence = view(row);
      if (absence.status !== 'APPROVED' || absence.effect !== conference.effect)
        throw new ConflictError('A conferência exige falta aprovada e efeito salarial explícito coincidente.');
      if (conference.foundation.trim().length < 10)
        throw new ValidationError('A conferência exige um fundamento de pelo menos 10 caracteres.');
      await this.assertEditablePeriod(companyId, absence.employeeId, absence.startDate, absence.endDate, transaction);
      const minutes = conference.effect === 'LOSS' ? confirmedMinutes(absence, conference) : null;
      const previous = await AttendanceEntityModel.findOne({
        where: { companyId, type: 'ABSENCE_CONFERENCE', parentId: id }, order: [['version', 'DESC']], transaction,
      });
      const version = (previous?.version ?? 0) + 1;
      const data = { absenceVersion: row.version, absence, effect: conference.effect, conference, minutes,
        legalBasis: conference.effect === 'LOSS' ? 'LGT, Lei n.º 12/23, arts. 237.º/7 e 240.º/2' : null };
      const saved = await AttendanceEntityModel.create({
        id: randomUUID(), companyId, employeeId: absence.employeeId, type: 'ABSENCE_CONFERENCE', parentId: id,
        periodStart: absence.startDate, periodEnd: absence.endDate, status: 'CONFIRMED', version,
        uniqueDayKey: `${id}:${version}`, data, createdBy: actor,
      }, { transaction });
      return { id: saved.id, version: saved.version, ...data };
    });
  }

  async alerts(companyId: number, employeeId: string, today = businessDate()) {
    return withAbsenceTenant(companyId, async transaction => {
      const employee = await this.employee(companyId, employeeId, transaction);
      const year = today.slice(0, 4);
      const rows = await AttendanceEntityModel.findAll({
        where: { companyId, employeeId, type: 'ABSENCE', status: 'APPROVED',
          ...overlap(`${year}-01-01`, `${year}-12-31`) }, order: [['id', 'ASC']], transaction,
      });
      return absenceExcess(rows.map(view), today, employee.normalAbsenceDayMinutes);
    });
  }

  private write<T>(companyId: number, run: (transaction: Transaction) => Promise<T>) {
    return withAbsenceTenant(companyId, async transaction => {
      await lockAbsenceSchedule(companyId, transaction);
      return run(transaction);
    });
  }

  private async require(companyId: number, id: string, transaction: Transaction, version?: number) {
    const row = await AttendanceEntityModel.findOne({ where: { companyId, type: 'ABSENCE', id }, transaction });
    if (!row) throw new NotFoundError('Falta');
    if (version !== undefined && row.version !== version) throw new ConflictError('Versão da falta desactualizada.');
    return row;
  }

  private async employee(companyId: number, id: string, transaction: Transaction) {
    const row = await EmployeeModel.findOne({ where: { companyId, id }, transaction });
    if (!row) throw new NotFoundError('Trabalhador');
    return row;
  }

  private async validateFields(companyId: number, employeeId: string, fields: AbsenceFields, transaction: Transaction) {
    if (fields.startDate > fields.endDate) throw new ValidationError('O fim da falta precede o início.');
    durationUnits(fields.duration);
    await this.assertOutsideLeave(companyId, employeeId, fields.startDate, fields.endDate, transaction);
    if (!fields.attachmentIds.length) return;
    const documents = await DocumentModel.findAll({
      where: { companyId, id: fields.attachmentIds, status: { [Op.in]: ['ACTIVE', 'ARCHIVED', 'EXPIRED'] } }, transaction,
    });
    if (documents.length !== fields.attachmentIds.length || documents.some(row =>
      (row.employeeId && row.employeeId !== employeeId) || !row.data.currentVersionId))
      throw new NotFoundError('Anexo');
  }

  private async releaseAttendanceLinks(companyId: number, employeeId: string, absenceId: string, transaction: Transaction) {
    const occurrences = await AttendanceEntityModel.findAll({
      where: { companyId, employeeId, type: 'OCCURRENCE', status: 'CLASSIFIED' }, transaction,
    });
    for (const occurrence of occurrences.filter(item => item.data.absenceId === absenceId)) {
      const replacement = await AttendanceEntityModel.findOne({
        where: { companyId, employeeId, type: 'ABSENCE', status: 'APPROVED',
          ...overlap(occurrence.workDate!, occurrence.workDate!) },
        order: [['id', 'ASC']], transaction,
      });
      await occurrence.update({ status: replacement ? 'CLASSIFIED' : 'PENDING', version: occurrence.version + 1,
        data: { ...occurrence.data, absenceId: replacement?.id ?? null } }, { transaction });
    }
  }

  private async assertOutsideLeave(companyId: number, employeeId: string, startDate: string, endDate: string, transaction: Transaction) {
    if (await findLeaveConflict({ companyId, employeeId, startDate, endDate, statuses: APPROVED_LEAVE_STATUSES, transaction }))
      throw new ConflictError('A falta sobrepõe férias aprovadas.');
  }

  private async assertEditablePeriod(companyId: number, employeeId: string, startDate: string, endDate: string,
    transaction: Transaction) {
    const periods = await PayrollPeriodModel.findAll({
      where: { companyId, startDate: { [Op.lte]: endDate }, endDate: { [Op.gte]: startDate } }, transaction,
    });
    if (periods.some(period => period.status === 'CLOSED'))
      throw new ConflictError('A falta intersecta um período salarial fechado.');
    if (!periods.length) return;
    const runs = await PayrollRunModel.findAll({
      where: { companyId, periodId: periods.map(period => period.id), status: { [Op.in]: ['APPROVED', 'CLOSED'] },
        runType: { [Op.ne]: 'SIMULATION' } }, transaction,
    });
    if (runs.some(run => run.employeeIds.includes(employeeId)))
      throw new ConflictError('A falta já pertence a processamento aprovado. É necessária reconciliação.');
  }
}
