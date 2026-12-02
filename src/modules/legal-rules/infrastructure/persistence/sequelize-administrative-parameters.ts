import { randomUUID } from 'node:crypto';
import { DataTypes, Model, Transaction } from 'sequelize';
import { sequelize } from '../../../../infra/database';
import { ConflictError, NotFoundError } from '../../../../shared/errors/app.error';
import { withRecordTransaction } from '../../../../shared/infrastructure/persistence/sequelize-record-store';
import { withTenantTransaction } from '../../../../shared/infrastructure/persistence/sequelize-tenant-transaction';
import type { TransactionalAuditPort } from '../../../audit/application/ports/audit-engine.ports';
import { assertCompanyAdministrator } from '../../../tenancy/infrastructure/persistence/readers/company-administrator';
import { CompanyModel } from '../../../tenancy/infrastructure/persistence/models/company.model';
import { administrativeEligibility, administrativeMonthRange, type AdministrativeParameter, type ParameterState } from '../../domain/administrative-parameters';

export class AdministrativeParameterModel extends Model {
  declare id: string;
  declare seriesId: string;
  declare revision: number;
  declare version: number;
  declare state: ParameterState;
  declare parameter: AdministrativeParameter;
  declare actorId: number;
  declare reason: string | null;
  declare createdAt: Date;
}

AdministrativeParameterModel.init({
  id: { type: DataTypes.UUID, primaryKey: true, allowNull: false },
  companyId: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false },
  seriesId: { type: DataTypes.UUID, allowNull: false },
  revision: { type: DataTypes.INTEGER, allowNull: false },
  version: { type: DataTypes.INTEGER, allowNull: false },
  state: { type: DataTypes.STRING(16), allowNull: false },
  parameter: { type: DataTypes.JSON, allowNull: false },
  actorId: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false },
  reason: { type: DataTypes.STRING(1000), allowNull: true },
}, { sequelize, tableName: 'administrative_legal_parameters', updatedAt: false });

function currentParameters(companyId: number, transaction: Transaction, lock = false) {
  return AdministrativeParameterModel.findAll({ where: { companyId },
    order: [['revision', 'DESC'], ['id', 'ASC']], transaction, ...(lock && { lock: transaction.LOCK.SHARE }) }).then(rows => {
    const latest = new Map<string, AdministrativeParameterModel>();
    for (const row of rows) if (!latest.has(row.seriesId)) latest.set(row.seriesId, row);
    return [...latest.values()];
  });
}

export async function readAdministrativeEligibility(companyId: number, start: string, end: string, transaction: Transaction, lock = false) {
  const rows = await currentParameters(companyId, transaction, lock);
  return administrativeEligibility(rows.map(row => ({
    ...row.parameter, state: row.state, seriesId: row.seriesId, revision: row.revision, version: row.version,
  })), start, end);
}

export async function assertAdministrativeEligibility(companyId: number, start: string, end: string, transaction: Transaction) {
  await CompanyModel.findByPk(companyId, { attributes: ['id'], transaction, lock: transaction.LOCK.UPDATE });
  const found = await readAdministrativeEligibility(companyId, start, end, transaction, true);
  if (!found.eligible) {
    const missing = [!found.irt.length && 'IRT', !found.inss.length && 'INSS'].filter(Boolean).join(' e ');
    throw new ConflictError(`Falta validação administrativa vigente de ${missing} para a competência.`);
  }
  return { irt: found.irt.map(row => ({ id: row.seriesId, version: row.version, revision: row.revision })),
    inss: found.inss.map(row => ({ id: row.seriesId, version: row.version, revision: row.revision })) };
}

export class SequelizeAdministrativeParameters {
  constructor(private readonly audit?: TransactionalAuditPort, private readonly now = () => new Date()) {}

  list(companyId: number) {
    return withTenantTransaction(companyId, transaction => currentParameters(companyId, transaction));
  }

  history(companyId: number, id: string) {
    return withTenantTransaction(companyId, async transaction => {
      const revisions = await AdministrativeParameterModel.findAll({ where: { companyId, seriesId: id },
        order: [['revision', 'DESC']], transaction });
      if (!revisions.length) throw new NotFoundError('Parâmetro legal');
      return { current: revisions[0], revisions };
    });
  }

  eligibility(companyId: number, month: string) {
    const { start, end } = administrativeMonthRange(month);
    return withTenantTransaction(companyId, transaction => readAdministrativeEligibility(companyId, start, end, transaction));
  }

  create(companyId: number, actor: number, parameter: AdministrativeParameter) {
    return this.change(companyId, actor, randomUUID(), 0, 'create', parameter);
  }

  revise(companyId: number, actor: number, id: string, expectedRevision: number, parameter: AdministrativeParameter) {
    return this.change(companyId, actor, id, expectedRevision, 'revise', parameter);
  }

  transition(companyId: number, actor: number, id: string, expectedRevision: number, action: 'validate' | 'revoke', reason?: string) {
    return this.change(companyId, actor, id, expectedRevision, action, undefined, reason);
  }

  private change(companyId: number, actor: number, seriesId: string, expectedRevision: number,
    action: 'create' | 'revise' | 'validate' | 'revoke', input?: AdministrativeParameter, reason?: string) {
    return withTenantTransaction(companyId, async transaction => {
      const company = await CompanyModel.findByPk(companyId, { attributes: ['id'], transaction, lock: transaction.LOCK.UPDATE });
      if (!company) throw new NotFoundError('Empresa');
      if (action === 'validate' || action === 'revoke') await assertCompanyAdministrator(companyId, actor, transaction);
      const previous = action === 'create' ? null : await AdministrativeParameterModel.findOne({
        where: { companyId, seriesId }, order: [['revision', 'DESC']], transaction,
      });
      if (!previous && action !== 'create') throw new NotFoundError('Parâmetro legal');
      if ((previous?.revision ?? 0) !== expectedRevision) throw new ConflictError('A revisão do parâmetro legal mudou.');
      if ((action === 'validate' && previous?.state !== 'PENDING') ||
          (action === 'revoke' && previous?.state !== 'VALIDATED') ||
          (action === 'revise' && previous?.state === 'VALIDATED'))
        throw new ConflictError('A transição não é permitida. Revogue um parâmetro validado antes de criar nova versão.');
      if (input && previous && previous.parameter.category !== input.category)
        throw new ConflictError('A categoria identifica a série do parâmetro legal.');
      const version = (previous?.version ?? 1) + Number(action === 'revise' && previous?.state === 'REVOKED');
      const state: ParameterState = action === 'validate' ? 'VALIDATED' : action === 'revoke' ? 'REVOKED' : 'PENDING';
      const parameter = input ?? previous!.parameter;
      const now = this.now();
      const row = await AdministrativeParameterModel.create({
        id: randomUUID(), companyId, seriesId, revision: expectedRevision + 1, version, state,
        parameter, actorId: actor, reason: reason ?? null, createdAt: now,
      }, { transaction });
      if (this.audit) {
        const audit = this.audit;
        const event = `legal-parameter.${action}`;
        await withRecordTransaction(transaction, companyId, context => audit.append({
          eventId: row.id, eventType: event, action: event, category: 'COMPLIANCE', severity: 'MEDIUM',
          scope: 'TENANT', tenantId: String(companyId), actor: { actorType: 'USER', actorId: String(actor) },
          resource: { resourceType: 'administrative_legal_parameter', resourceId: seriesId, resourceVersion: String(row.revision) },
          outcome: 'SUCCESS', occurredAt: now.toISOString(), sourceId: 'legal-parameters',
          metadata: { category: parameter.category, version },
          changes: [{ field: 'state', before: previous?.state, after: state },
            { field: 'revision', before: previous?.revision, after: row.revision },
            ...(['title', 'source', 'effectiveFrom', 'effectiveTo'] as const).flatMap(field =>
              previous?.parameter[field] === parameter[field] ? []
                : [{ field, before: previous?.parameter[field], after: parameter[field] }])],
        }, context));
      }
      return row;
    });
  }
}
