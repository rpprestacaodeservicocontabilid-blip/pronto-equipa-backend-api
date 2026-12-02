import { Op, QueryTypes, Transaction, UniqueConstraintError } from 'sequelize';
import { randomUUID } from 'node:crypto';
import { sequelize } from '../../../../../infra/database';
import { businessDate } from '../../../../../shared/utils/business-date';
import {
  ConflictError,
  NotFoundError,
  ValidationError,
} from '../../../../../shared/errors/app.error';
import { EmployeeModel } from '../../../../employees/infrastructure/persistence/models/employee.model';
import { CompanyModel } from '../../../../tenancy/infrastructure/persistence/models/company.model';
import { DocumentModel } from '../../../../documents/infrastructure/persistence/models/documents.models';
import {
  EmploymentContract,
  EmploymentContractProps,
} from '../../../domain/aggregates/employment-contract.aggregate';
import {
  ContractListQuery,
  ContractRecord,
  ContractRepository,
  ContractType,
} from '../../../domain/repositories/contract.repository';
import { ContractPeriod } from '../../../domain/value-objects/contract-period.vo';
import { ContractNumber } from '../../../domain/value-objects/contract-number.vo';
import { addCivilDays, DEFAULT_EXPIRATION_WINDOWS, remainingCivilDays, validateExpirationWindows, validateReferenceDate } from '../../../domain/value-objects/contract-expiration';
import { ContractOutboxModel } from '../models/contract-outbox.model';
import { ContractAlertModel } from '../models/contract-alert.model';
import { ContractRecordModel } from '../models/contract-record.model';
import { ContractTypeModel } from '../models/contract-type.model';
import { EmploymentContractModel } from '../models/employment-contract.model';

const mapContract = (row: EmploymentContractModel): EmploymentContractProps => ({
  id: row.id,
  companyId: row.companyId,
  employeeId: row.employeeId,
  contractNumber: row.contractNumber,
  typeCode: row.typeCode,
  legalRuleVersionId: row.legalRuleVersionId,
  status: row.status,
  startDate: String(row.startDate).slice(0, 10),
  endDate: row.endDate ? String(row.endDate).slice(0, 10) : null,
  currency: row.currency,
  salaryAmount: row.salaryAmount === null ? null : String(row.salaryAmount),
  terms: row.terms,
  version: row.version,
  previousContractId: row.previousContractId,
});

const withTenant = async <T>(
  companyId: number,
  operation: (transaction: Transaction) => Promise<T>,
): Promise<T> =>
  sequelize.transaction(async (transaction) => {
    if (sequelize.getDialect() === 'postgres') {
      await sequelize.query("SELECT set_config('app.current_tenant', :companyId, true)", {
        replacements: { companyId: String(companyId) },
        type: QueryTypes.SELECT,
        transaction,
      });
    }
    return operation(transaction);
  });

const typeToEvent: Record<string, string> = {
  SUBMITTED: 'contracts.submitted',
  APPROVED: 'contracts.approved',
  REJECTED: 'contracts.rejected',
  ACTIVE: 'contracts.activated',
  RENEWAL: 'contracts.renewed',
  AMENDMENT: 'contracts.amended',
  SUSPENSION: 'contracts.suspended',
  RESUMPTION: 'contracts.resumed',
  TERMINATION: 'contracts.terminated',
  EXPIRED: 'contracts.expired',
  CANCELLED: 'contracts.cancelled',
  ANNULMENT: 'contracts.annulled',
  ARCHIVE: 'contracts.archived',
};

export class SequelizeContractRepository implements ContractRepository {
  async create(
    contract: EmploymentContractProps,
    actorUserId: number,
  ): Promise<EmploymentContractProps> {
    return withTenant(contract.companyId, async (transaction) => {
      const employee = await EmployeeModel.findOne({
        where: { id: contract.employeeId, companyId: contract.companyId },
        transaction,
        lock: transaction.LOCK.UPDATE,
      });
      if (!employee) throw new NotFoundError('Employee');

      const type = await ContractTypeModel.findOne({
        where: {
          code: contract.typeCode,
          active: true,
          [Op.or]: [{ companyId: contract.companyId }, { companyId: null }],
        },
        transaction,
      });
      if (!type) throw new ValidationError('Contract type is inactive or unavailable.');
      if (type.requiresEndDate && !contract.endDate) {
        throw new ValidationError('This contract type requires an end date.');
      }
      const contractWithLegalRule = { ...contract, legalRuleVersionId: type.legalRuleVersionId };

      const overlapping = await EmploymentContractModel.findOne({
        where: {
          companyId: contract.companyId,
          employeeId: contract.employeeId,
          status: { [Op.in]: ['PENDING_APPROVAL', 'APPROVED', 'ACTIVE', 'SUSPENDED', 'RENEWED'] },
          startDate: { [Op.lte]: contract.endDate ?? '9999-12-31' },
          [Op.or]: [{ endDate: null }, { endDate: { [Op.gte]: contract.startDate } }],
        },
        transaction,
      });
      if (overlapping)
        throw new ConflictError('An incompatible contract already overlaps this period.');

      let row: EmploymentContractModel;
      try {
        row = await EmploymentContractModel.create(
          { ...contractWithLegalRule, createdAt: new Date(), updatedAt: new Date() },
          { transaction },
        );
      } catch (error) {
        if (error instanceof UniqueConstraintError) {
          throw new ConflictError('Contract number already exists in this company.');
        }
        throw error;
      }
      const now = new Date();
      await ContractRecordModel.create(
        {
          companyId: contract.companyId,
          contractId: contract.id,
          type: 'CREATED',
          actorUserId,
          payload: { snapshot: contractWithLegalRule },
          createdAt: now,
        },
        { transaction },
      );
      await ContractOutboxModel.create(
        {
          companyId: contract.companyId,
          aggregateId: contract.id,
          eventType: 'contracts.created',
          payload: { contractId: contract.id, employeeId: contract.employeeId },
          occurredAt: now,
          publishedAt: null,
        },
        { transaction },
      );
      return mapContract(row);
    });
  }

  async find(companyId: number, id: string): Promise<EmploymentContractProps | null> {
    return withTenant(companyId, async (transaction) => {
      const row = await EmploymentContractModel.findOne({ where: { id, companyId }, transaction });
      return row ? mapContract(row) : null;
    });
  }

  async list(companyId: number, query: ContractListQuery) {
    return withTenant(companyId, async (transaction) => {
      const where: Record<string | symbol, unknown> = { companyId };
      if (query.employeeId) where.employeeId = query.employeeId;
      if (query.status) where.status = query.status;
      if (query.typeCode) where.typeCode = query.typeCode;
      const expiration = query.expiration ?? (query.expiringWithinDays !== undefined ? 'upcoming' : undefined);
      const today = query.asOfDate ?? businessDate();
      const windows = expiration ? await this.expirationWindows(companyId, transaction) : [];
      if (expiration) {
        validateReferenceDate(today);
        const maximum = windows[windows.length - 1];
        const days = Math.min(query.expiringWithinDays ?? maximum, maximum);
        const until = addCivilDays(today, days);
        where.startDate = { [Op.lte]: today };
        if (expiration === 'upcoming') {
          where.status = 'ACTIVE';
          where.endDate = { [Op.between]: [today, until] };
        } else {
          where[Op.or] = [
            { status: 'ACTIVE', endDate: { [Op.lte]: until } },
            { status: { [Op.in]: ['EXPIRED', 'SUSPENDED'] }, endDate: { [Op.lt]: today } },
          ];
        }
      }
      const result = await EmploymentContractModel.findAndCountAll({
        where,
        limit: query.limit,
        offset: (query.page - 1) * query.limit,
        order: [
          ['endDate', 'ASC'],
          ['createdAt', 'DESC'],
          ['id', 'ASC'],
        ],
        transaction,
      });
      return {
        data: result.rows.map(row => {
          const contract = mapContract(row);
          if (!expiration || !contract.endDate) return contract;
          const daysRemaining = remainingCivilDays(today, contract.endDate);
          return {
            ...contract, daysRemaining,
            alertWindow: daysRemaining < 0 ? null : windows.find(window => daysRemaining <= window) ?? null,
          };
        }),
        pagination: {
          page: query.page,
          limit: query.limit,
          total: result.count,
          totalPages: Math.ceil(result.count / query.limit),
        },
      };
    });
  }

  async updateDraft(
    companyId: number,
    id: string,
    expectedVersion: number,
    changes: Partial<
      Pick<
        EmploymentContractProps,
        | 'typeCode'
        | 'legalRuleVersionId'
        | 'startDate'
        | 'endDate'
        | 'currency'
        | 'salaryAmount'
        | 'terms'
      >
    >,
    actorUserId: number,
  ): Promise<EmploymentContractProps> {
    return withTenant(companyId, async (transaction) => {
      const row = await this.lockContract(companyId, id, transaction);
      if (row.status !== 'DRAFT')
        throw new ConflictError('Only draft contracts can be edited directly.');
      this.assertVersion(row, expectedVersion);
      if (changes.typeCode) {
        const type = await ContractTypeModel.findOne({
          where: {
            code: changes.typeCode,
            active: true,
            [Op.or]: [{ companyId }, { companyId: null }],
          },
          transaction,
        });
        if (!type) throw new ValidationError('Contract type is inactive or unavailable.');
        if (type.requiresEndDate && !(changes.endDate ?? row.endDate)) {
          throw new ValidationError('This contract type requires an end date.');
        }
        changes.legalRuleVersionId = type.legalRuleVersionId;
      }
      const updated = { ...mapContract(row), ...changes, version: row.version + 1 };
      ContractPeriod.create(updated.startDate, updated.endDate);
      if (!/^[A-Z]{3}$/.test(updated.currency)) {
        throw new ValidationError('Currency must be a three-letter ISO code.');
      }
      if (
        updated.salaryAmount !== null &&
        (!/^\d+(\.\d{1,2})?$/.test(updated.salaryAmount) || Number(updated.salaryAmount) < 0)
      ) {
        throw new ValidationError('Contract salary must be a non-negative amount.');
      }
      const now = new Date();
      await row.update({ ...changes, version: updated.version, updatedAt: now }, { transaction });
      await this.record(transaction, companyId, id, 'DRAFT_UPDATED', actorUserId, {
        changes,
        snapshot: updated,
      });
      await ContractOutboxModel.create(
        {
          companyId,
          aggregateId: id,
          eventType: 'contracts.draft_updated',
          payload: { contractId: id, version: updated.version },
          occurredAt: now,
          publishedAt: null,
        },
        { transaction },
      );
      return updated;
    });
  }

  async transition(
    companyId: number,
    id: string,
    expectedVersion: number,
    status: EmploymentContractProps['status'],
    recordType: string,
    actorUserId: number,
    payload: Record<string, unknown> = {},
  ): Promise<EmploymentContractProps> {
    return withTenant(companyId, async (transaction) => {
      const row = await this.lockContract(companyId, id, transaction);
      this.assertVersion(row, expectedVersion);
      const current = mapContract(row);
      const aggregate = EmploymentContract.restore(current);
      if (status === 'CANCELLED' && ['ACTIVE', 'SUSPENDED'].includes(current.status) &&
          (recordType !== 'ANNULMENT' || typeof payload.reason !== 'string' || !payload.reason.trim()))
        throw new ConflictError('Annulment of an effective contract requires a reason and the annulment operation.');
      if (status === 'ACTIVE' && current.startDate > businessDate()) {
        throw new ConflictError('A contract cannot be activated before its start date.');
      }
      const changed = aggregate.transition(status);
      if (
        status === 'ACTIVE' &&
        changed.endDate &&
        changed.endDate < businessDate()
      ) {
        throw new ConflictError('An expired contract cannot be activated.');
      }
      const now = new Date();
      await row.update({ status, version: changed.version, updatedAt: now }, { transaction });
      await this.record(transaction, companyId, id, recordType, actorUserId, {
        ...payload,
        snapshot: { ...current, ...changed },
      });
      await ContractOutboxModel.create(
        {
          companyId,
          aggregateId: id,
          eventType: typeToEvent[recordType] ?? `contracts.${recordType.toLowerCase()}`,
          payload: { contractId: id, employeeId: row.employeeId, status, ...payload },
          occurredAt: now,
          publishedAt: null,
        },
        { transaction },
      );
      return { ...current, status, version: changed.version };
    });
  }

  async addRecord(
    companyId: number,
    id: string,
    expectedVersion: number,
    recordType: string,
    actorUserId: number,
    payload: Record<string, unknown>,
  ): Promise<EmploymentContractProps> {
    if (recordType === 'RENEWAL')
      return this.renew(companyId, id, expectedVersion, actorUserId, payload);
    return withTenant(companyId, async (transaction) => {
      const row = await this.lockContract(companyId, id, transaction);
      this.assertVersion(row, expectedVersion);
      const archiveAllowed =
        recordType === 'ARCHIVE' && ['EXPIRED', 'TERMINATED'].includes(row.status);
      if (
        !['ACTIVE', 'SUSPENDED'].includes(row.status) &&
        recordType !== 'DOCUMENT' &&
        !archiveAllowed
      ) {
        throw new ConflictError('This operation requires an effective contract.');
      }
      const current = mapContract(row);
      const changes = (payload.changes ?? {}) as Partial<EmploymentContractProps>;
      const updated: EmploymentContractProps = {
        ...current,
        ...changes,
        version: row.version + 1,
      };
      if (recordType === 'DOCUMENT') {
        const document = await DocumentModel.findOne({
          where: {
            id: String(payload.documentId ?? ''), companyId,
            [Op.or]: [{ employeeId: row.employeeId }, { employeeId: null }],
            status: { [Op.notIn]: ['DELETED', 'ARCHIVED', 'QUARANTINED'] },
          },
          attributes: ['id'], transaction,
        });
        if (!document) throw new NotFoundError('Document');
      } else if (recordType === 'AMENDMENT') {
        const effectiveDate = String(payload.effectiveDate ?? '');
        if (effectiveDate < businessDate()) {
          throw new ValidationError('Retroactive amendments are not permitted.');
        }
      } else if (recordType === 'SUSPENSION' && current.status !== 'ACTIVE') {
        throw new ConflictError('Only an active contract can be suspended.');
      }

      const now = new Date();
      await row.update(
        {
          endDate: updated.endDate,
          salaryAmount: updated.salaryAmount,
          terms: updated.terms,
          version: updated.version,
          updatedAt: now,
        },
        { transaction },
      );
      if (recordType === 'SUSPENSION') {
        await row.update({ status: 'SUSPENDED' }, { transaction });
        updated.status = 'SUSPENDED';
      }
      await this.record(transaction, companyId, id, recordType, actorUserId, {
        ...payload,
        snapshot: updated,
      });
      await ContractOutboxModel.create(
        {
          companyId,
          aggregateId: id,
          eventType: typeToEvent[recordType] ?? `contracts.${recordType.toLowerCase()}`,
          payload: { contractId: id, employeeId: row.employeeId, ...payload },
          occurredAt: now,
          publishedAt: null,
        },
        { transaction },
      );
      return updated;
    });
  }

  private async renew(companyId: number, id: string, expectedVersion: number,
    actorUserId: number, payload: Record<string, unknown>): Promise<EmploymentContractProps> {
    try {
      return await withTenant(companyId, async transaction => {
        const reference = await EmploymentContractModel.findOne({ where: { companyId, id }, attributes: ['employeeId'], transaction });
        if (!reference) throw new NotFoundError('Contract');
        // Match registration's lock order so concurrent registrations and renewals cannot overlap.
        await EmployeeModel.findOne({
          where: { companyId, id: reference.employeeId }, transaction, lock: transaction.LOCK.UPDATE,
        });
        const predecessor = await this.lockContract(companyId, id, transaction);
        this.assertVersion(predecessor, expectedVersion);
        const current = mapContract(predecessor);
        const endDate = String(payload.newEndDate ?? '');
        const today = businessDate();
        const aggregate = EmploymentContract.restore(current);
        aggregate.assertRenewable(endDate);
        if (current.startDate > today)
          throw new ConflictError('A contract cannot be renewed before its start date.');
        if (endDate < today) throw new ValidationError('The renewal end date cannot precede today.');
        if (typeof payload.reason !== 'string' || !payload.reason.trim()) throw new ValidationError('A renewal reason is required.');

        const type = await ContractTypeModel.findOne({
          where: { code: current.typeCode, active: true, [Op.or]: [{ companyId }, { companyId: null }] },
          transaction,
        });
        if (!type) throw new ValidationError('Contract type is no longer available.');
        if (type.maxRenewals !== null) {
          const chain = [id];
          let previousId = current.previousContractId;
          while (previousId) {
            if (chain.includes(previousId)) throw new ConflictError('Invalid contract renewal chain.');
            chain.push(previousId);
            const prior = await EmploymentContractModel.findOne({
              where: { id: previousId, companyId, employeeId: current.employeeId },
              attributes: ['previousContractId'], transaction,
            });
            previousId = prior?.previousContractId;
          }
          const count = await ContractRecordModel.count({
            where: { companyId, contractId: { [Op.in]: chain }, type: 'RENEWAL' }, transaction,
          });
          if (count >= type.maxRenewals) throw new ConflictError('Maximum contract renewals reached.');
        }
        const startDate = addCivilDays(current.endDate!, 1);
        ContractPeriod.create(startDate, endDate);
        const overlap = await EmploymentContractModel.findOne({
          where: {
            companyId, employeeId: current.employeeId, id: { [Op.ne]: id },
            status: { [Op.in]: ['PENDING_APPROVAL', 'APPROVED', 'ACTIVE', 'SUSPENDED', 'RENEWED'] },
            startDate: { [Op.lte]: endDate },
            [Op.or]: [{ endDate: null }, { endDate: { [Op.gte]: startDate } }],
          },
          transaction, lock: transaction.LOCK.UPDATE,
        });
        if (overlap) throw new ConflictError('An incompatible contract already overlaps the renewal period.');
        const renewed = aggregate.transition('RENEWED');
        const suffix = `-R${renewed.version}`;
        const number = ContractNumber.create(typeof payload.contractNumber === 'string' ? payload.contractNumber
          : current.contractNumber.slice(0, 50 - suffix.length) + suffix).value;
        const successor = {
          ...current, id: randomUUID(), previousContractId: id,
          contractNumber: number, status: 'ACTIVE' as const, startDate, endDate,
          version: renewed.version, legalRuleVersionId: type.legalRuleVersionId,
        };
        const row = await EmploymentContractModel.create(successor, { transaction });
        await predecessor.update({ status: renewed.status, version: renewed.version }, { transaction });
        const links = { previousContractId: id, successorContractId: successor.id };
        await this.record(transaction, companyId, id, 'RENEWAL', actorUserId, {
          ...links, newEndDate: endDate, reason: payload.reason, snapshot: renewed,
        });
        await this.record(transaction, companyId, successor.id, 'CREATED', actorUserId, { ...links, snapshot: successor });
        await ContractOutboxModel.create({
          companyId, aggregateId: id, eventType: typeToEvent.RENEWAL,
          payload: { contractId: id, employeeId: current.employeeId, ...links, newEndDate: endDate },
          occurredAt: new Date(), publishedAt: null,
        }, { transaction });
        return mapContract(row);
      });
    } catch (error) {
      if (error instanceof UniqueConstraintError) throw new ConflictError('Contract number or renewal successor already exists.');
      throw error;
    }
  }

  async records(companyId: number, id: string, type?: string): Promise<ContractRecord[]> {
    return withTenant(companyId, async (transaction) => {
      const rows = await ContractRecordModel.findAll({
        where: { companyId, contractId: id, ...(type ? { type } : {}) },
        order: [
          ['createdAt', 'ASC'],
          ['id', 'ASC'],
        ],
        transaction,
      });
      return rows.map((row) => ({
        id: row.id,
        type: row.type,
        actorUserId: row.actorUserId,
        createdAt: row.createdAt,
        payload: row.payload,
      }));
    });
  }

  async listTypes(companyId: number): Promise<ContractType[]> {
    return withTenant(companyId, async (transaction) => {
      const rows = await ContractTypeModel.findAll({
        where: { active: true, [Op.or]: [{ companyId }, { companyId: null }] },
        order: [['name', 'ASC']],
        transaction,
      });
      return rows.map((row) => ({
        id: row.id,
        companyId: row.companyId,
        code: row.code,
        name: row.name,
        legalRuleVersionId: row.legalRuleVersionId,
        requiresEndDate: row.requiresEndDate,
        maxRenewals: row.maxRenewals,
        active: row.active,
      }));
    });
  }

  async createType(
    companyId: number,
    input: Omit<ContractType, 'id' | 'companyId'>,
  ): Promise<ContractType> {
    return withTenant(companyId, async (transaction) => {
      const existing = await ContractTypeModel.findOne({
        where: { companyId, code: input.code },
        transaction,
      });
      if (existing) throw new ConflictError('Contract type code already exists in this company.');
      const row = await ContractTypeModel.create(
        { ...input, companyId, createdAt: new Date(), updatedAt: new Date() },
        { transaction },
      );
      return {
        id: row.id,
        companyId: row.companyId,
        code: row.code,
        name: row.name,
        legalRuleVersionId: row.legalRuleVersionId,
        requiresEndDate: row.requiresEndDate,
        maxRenewals: row.maxRenewals,
        active: row.active,
      };
    });
  }

  async verifyEmployee(companyId: number, employeeId: string): Promise<boolean> {
    return withTenant(companyId, async (transaction) =>
      Boolean(
        await EmployeeModel.findOne({
          where: { companyId, id: employeeId },
          attributes: ['id'],
          transaction,
        }),
      ),
    );
  }

  getExpirationWindows(companyId: number): Promise<number[]> {
    return withTenant(companyId, transaction => this.expirationWindows(companyId, transaction));
  }

  setExpirationWindows(companyId: number, windows: number[]): Promise<number[]> {
    const sorted = validateExpirationWindows(windows);
    return withTenant(companyId, async transaction => {
      const company = await CompanyModel.findByPk(companyId, {
        attributes: ['id', 'settings'], transaction, lock: transaction.LOCK.UPDATE,
      });
      if (!company) throw new NotFoundError('Company');
      await company.update({ settings: { ...company.settings, contractExpirationWindows: sorted } }, { transaction });
      return sorted;
    });
  }

  private async expirationWindows(companyId: number, transaction: Transaction): Promise<number[]> {
    const company = await CompanyModel.findByPk(companyId, { attributes: ['settings'], transaction });
    if (!company) throw new NotFoundError('Company');
    const configured = company.settings?.contractExpirationWindows;
    return validateExpirationWindows(Array.isArray(configured) ? configured : DEFAULT_EXPIRATION_WINDOWS);
  }

  async generateExpirationAlerts(companyId: number, asOfDate: string): Promise<number> {
    validateReferenceDate(asOfDate);
    return withTenant(companyId, async transaction => {
      let generated = 0;
      const windows = await this.expirationWindows(companyId, transaction);
      const contracts = await EmploymentContractModel.findAll({
        where: {
          companyId, status: 'ACTIVE', startDate: { [Op.lte]: asOfDate },
          endDate: { [Op.between]: [asOfDate, addCivilDays(asOfDate, windows[windows.length - 1])] },
        },
        order: [['id', 'ASC']],
        transaction, lock: transaction.LOCK.UPDATE,
      });
      for (const contract of contracts) {
        const endDate = contract.endDate!;
        const daysRemaining = remainingCivilDays(asOfDate, endDate);
        const window = windows.find(days => daysRemaining <= days)!;
        const alertType = String(window) + '_DAYS';
        const [alert, created] = await ContractAlertModel.findOrCreate({
          where: { companyId, contractId: contract.id, alertType },
          defaults: { companyId, contractId: contract.id, alertType, scheduledAt: new Date(), sentAt: null },
          transaction,
        });
        if (!created) continue;
        generated++;
        await ContractOutboxModel.create({
          companyId, aggregateId: contract.id, eventType: 'contracts.expiring_soon',
          payload: {
            contractId: contract.id, employeeId: contract.employeeId, contractNumber: contract.contractNumber,
            endDate, daysRemaining, alertWindow: window, alertId: alert.id,
          },
          occurredAt: new Date(), publishedAt: null,
        }, { transaction });
      }
      return generated;
    });
  }

  private async lockContract(companyId: number, id: string, transaction: Transaction) {
    const row = await EmploymentContractModel.findOne({
      where: { id, companyId },
      transaction,
      lock: transaction.LOCK.UPDATE,
    });
    if (!row) throw new NotFoundError('Contract');
    return row;
  }

  private assertVersion(row: EmploymentContractModel, expectedVersion: number): void {
    if (row.version !== expectedVersion)
      throw new ConflictError('Contract was changed by another operation.');
  }

  private async record(
    transaction: Transaction,
    companyId: number,
    contractId: string,
    type: string,
    actorUserId: number | null,
    payload: Record<string, unknown>,
  ): Promise<void> {
    await ContractRecordModel.create(
      { companyId, contractId, type, actorUserId, payload, createdAt: new Date() },
      { transaction },
    );
  }
}
