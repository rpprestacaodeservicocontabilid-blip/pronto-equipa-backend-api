import { randomUUID } from 'node:crypto';
import { DataTypes, Model, Transaction } from 'sequelize';
import { sequelize } from '../../../infra/database';
import { ConflictError, NotFoundError, ValidationError } from '../../../shared/errors/app.error';
import { withTenantTransaction } from '../../../shared/infrastructure/persistence/sequelize-tenant-transaction';
import { lockAbsenceSchedule } from '../../attendance/infrastructure/persistence/repositories/sequelize-absence.repository';
import { EmployeeModel } from '../../employees/infrastructure/persistence/models/employee.model';
import { readProfessionalHistory } from '../../employees/infrastructure/persistence/repositories/sequelize-employee.repository';
import { hashLegalRules } from '../../legal-rules/domain/legal-rule-set';
import { SequelizeLegalRulesRepository } from '../../legal-rules/infrastructure/persistence/sequelize-legal-rules.repository';
import { AO_2026_ENGINE } from '../../payroll-engine/domain/rules/ao-2026';
import { hash } from '../../payroll/domain/payroll-result';
import { readClosedEmployeeMonth, type ClosedEmployeeMonthSource } from '../../payroll/infrastructure/adapters/sequelize-closed-employee-month';
import { salaryCents, salaryMoney } from '../../salary-structure/domain/services/salary-component-evaluator.service';
import { CompanyModel } from '../../tenancy/infrastructure/persistence/models/company.model';
import { calculateGrossCessation, cessationService, GrossCessationInput } from '../domain/gross-cessation';
import { calculateNetCessation, CESSATION_FISCAL_VERSION, type NetCessationInput } from '../domain/net-cessation';

type PreparationKey = { employeeId: string; endDate: string };
type Sources = { admissionDate: string; salaryHistoryId: number; salaryEffectiveFrom: string; base: string };
type SaveInput = {
  expectedRevision: number;
  confirmedSources: Pick<Sources, 'salaryHistoryId' | 'admissionDate' | 'base'>;
  input: GrossCessationInput;
};
type NetRequest = { expectedRevision: number; input: NetCessationInput };

export interface CessationFiscalMemory {
  fiscalVersion: number;
  rule: { id: string; version: string; integrityHash: string; engine: string };
  grossSource: { id: string; revision: number };
  identity: { company: string; worker: string };
  period: { startDate: string; endDate: string };
  closings: ClosedEmployeeMonthSource[];
  input: NetCessationInput;
  result: ReturnType<typeof calculateNetCessation>;
  calculationHash: string;
}

export class CessationPreparationModel extends Model {
  declare id: string;
  declare revision: number;
  declare kind: 'GROSS_CESSATION' | 'NET_CESSATION';
  declare calculationVersion: number;
  declare input: GrossCessationInput;
  declare result: ReturnType<typeof calculateGrossCessation>;
  declare sources: Sources;
  declare fiscalMemory: CessationFiscalMemory | null;
}

CessationPreparationModel.init({
  id: { type: DataTypes.UUID, primaryKey: true, allowNull: false },
  companyId: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false },
  employeeId: { type: DataTypes.UUID, allowNull: false },
  endDate: { type: DataTypes.DATEONLY, allowNull: false },
  revision: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false },
  kind: { type: DataTypes.STRING(32), allowNull: false },
  calculationVersion: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false },
  input: { type: DataTypes.JSON, allowNull: false },
  result: { type: DataTypes.JSON, allowNull: false },
  sources: { type: DataTypes.JSON, allowNull: false },
  fiscalMemory: { type: DataTypes.JSON, allowNull: true },
  createdBy: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false },
}, { sequelize, tableName: 'cessation_preparations', updatedAt: false });

const isoDay = (value: string | Date) => value instanceof Date ? value.toISOString().slice(0, 10) : value;

export class SequelizeCessationPreparations {
  private readonly legal = new SequelizeLegalRulesRepository();

  context(companyId: number, key: PreparationKey) {
    return withTenantTransaction(companyId, async transaction => {
      const { sources, service } = await this.readSources(companyId, key, transaction);
      const saved = await this.latest(companyId, key, transaction);
      return { ...key, sources, service, revision: saved?.revision ?? 0 };
    });
  }

  get(companyId: number, key: PreparationKey, revision?: number) {
    return withTenantTransaction(companyId, async transaction => {
      const row = revision === undefined ? await this.latest(companyId, key, transaction)
        : await CessationPreparationModel.findOne({ where: { companyId, ...key, revision }, transaction });
      if (!row) throw new NotFoundError('Preparação de cessação');
      return { preparation: row.toJSON(), requiresReconfirmation: true };
    });
  }

  save(companyId: number, actor: number, key: PreparationKey, request: SaveInput) {
    return withTenantTransaction(companyId, async transaction => {
      // The employee lock serializes first saves and revisions for the same worker.
      const { sources } = await this.readSources(companyId, key, transaction, true);
      const previous = await this.latest(companyId, key, transaction);
      if (request.expectedRevision !== (previous?.revision ?? 0))
        throw new ConflictError('A revisão da preparação mudou. Recarregue antes de confirmar.');
      const confirmed = request.confirmedSources;
      if (confirmed.admissionDate !== sources.admissionDate || confirmed.salaryHistoryId !== sources.salaryHistoryId ||
          salaryCents(confirmed.base) !== salaryCents(sources.base))
        throw new ConflictError('A admissão ou a base histórica mudou. Recarregue e confirme os dados em vigor.');
      const result = calculateGrossCessation(sources.admissionDate, key.endDate, sources.base, request.input);
      return CessationPreparationModel.create({
        id: randomUUID(), companyId, ...key, revision: request.expectedRevision + 1,
        kind: 'GROSS_CESSATION', calculationVersion: 1,
        input: request.input, result, sources, fiscalMemory: null, createdBy: actor,
      }, { transaction });
    });
  }

  previewNet(companyId: number, key: PreparationKey, request: NetRequest) {
    return this.withCurrentPreparation(companyId, key, request.expectedRevision, async (_transaction, row, calculate) =>
      ({ revision: row.revision, fiscalMemory: await calculate(request.input) }));
  }

  saveNet(companyId: number, actor: number, key: PreparationKey, request: NetRequest & { calculationHash: string }) {
    return this.withCurrentPreparation(companyId, key, request.expectedRevision, async (transaction, row, calculate) => {
      const fiscalMemory = await calculate(request.input);
      if (fiscalMemory.calculationHash !== request.calculationHash)
        throw new ConflictError('As fontes ou os dados da liquidação mudaram. Volte a calcular o líquido.');
      return CessationPreparationModel.create({
        id: randomUUID(), companyId, ...key, revision: row.revision + 1,
        kind: 'NET_CESSATION', calculationVersion: row.calculationVersion,
        input: row.input, result: row.result, sources: row.sources, fiscalMemory, createdBy: actor,
      }, { transaction });
    });
  }

  exportNet(companyId: number, key: PreparationKey, revision: number) {
    return this.withCurrentPreparation(companyId, key, revision, async (_transaction, row, calculate) => {
      const stored = row.fiscalMemory;
      if (row.kind !== 'NET_CESSATION' || !stored || stored.fiscalVersion !== CESSATION_FISCAL_VERSION)
        throw new ConflictError('Grave uma liquidação fiscal actual antes de exportar o PDF.');
      const current = await calculate(stored.input);
      if (stored.calculationHash !== current.calculationHash || hash(stored) !== hash(current))
        throw new ConflictError('A memória fiscal ou os fechos de origem mudaram. Volte a calcular e guardar o líquido.');
      return { ...key, revision: row.revision, fiscalMemory: current };
    });
  }

  private withCurrentPreparation<T>(companyId: number, key: PreparationKey, revision: number,
    operation: (transaction: Transaction, row: CessationPreparationModel,
      calculate: (input: NetCessationInput) => Promise<CessationFiscalMemory>) => Promise<T>) {
    return withTenantTransaction(companyId, async transaction => {
      // Use the same company lock as payroll preparation, approval, close and annulment.
      await lockAbsenceSchedule(companyId, transaction);
      const current = await this.readSources(companyId, key, transaction, true);
      const row = await this.latest(companyId, key, transaction);
      if (!row) throw new NotFoundError('Preparação de cessação');
      if (row.revision !== revision)
        throw new ConflictError('A preparação foi revista. Recarregue antes de calcular o líquido.');
      if (row.calculationVersion !== 1 || hash(row.sources) !== hash(current.sources) ||
          hash(row.result) !== hash(calculateGrossCessation(current.sources.admissionDate, key.endDate, current.sources.base, row.input)))
        throw new ConflictError('A memória bruta deixou de estar actual. Reconfirme e guarde a preparação.');
      return operation(transaction, row, async input => {
        const [year, month] = input.month.split('-').map(Number);
        const startDate = `${input.month}-01`;
        const endDate = new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10);
        const legal = await this.legal.resolve(companyId, startDate, endDate, transaction);
        if (!('payrollProfile' in legal.rules) || legal.rules.payrollProfile !== AO_2026_ENGINE || !legal.integrityHash ||
            hashLegalRules(legal.rules) !== legal.integrityHash)
          throw new ConflictError('A competência exige regras publicadas e compatíveis com o motor de 2026.');
        const { prior, sources: closings } = await readClosedEmployeeMonth(companyId, key.employeeId, startDate, endDate, transaction);
        const company = await CompanyModel.findByPk(companyId, { transaction });
        if (!company) throw new NotFoundError('Empresa');
        const memory = {
          fiscalVersion: CESSATION_FISCAL_VERSION,
          rule: { id: legal.ruleSetId, version: legal.version, integrityHash: legal.integrityHash, engine: AO_2026_ENGINE },
          grossSource: row.fiscalMemory?.grossSource ?? { id: row.id, revision: row.revision },
          identity: { company: company.name, worker: current.employeeName },
          period: { startDate, endDate }, closings, input, result: calculateNetCessation(row.result, input, prior),
        };
        return { ...memory, calculationHash: hash(memory) };
      });
    });
  }

  private latest(companyId: number, key: PreparationKey, transaction: Transaction) {
    return CessationPreparationModel.findOne({
      where: { companyId, ...key }, order: [['revision', 'DESC']], transaction,
    });
  }

  private async readSources(companyId: number, key: PreparationKey, transaction: Transaction, lock = false) {
    const worker = await EmployeeModel.findOne({ where: { companyId, id: key.employeeId }, transaction,
      ...(lock && { lock: transaction.LOCK.UPDATE }) });
    if (!worker) throw new NotFoundError('Trabalhador');
    const admissionDate = isoDay(worker.admissionDate);
    const service = cessationService(admissionDate, key.endDate);
    const { salary } = await readProfessionalHistory(companyId, key.employeeId, key.endDate, transaction);
    const cents = salary?.baseSalary == null ? 0n : salaryCents(String(salary.baseSalary));
    if (!salary || cents === 0n) throw new ValidationError('Não existe base histórica positiva em vigor no último dia do vínculo.');
    const sources: Sources = { admissionDate, salaryHistoryId: salary.id,
      salaryEffectiveFrom: isoDay(salary.effectiveFrom), base: salaryMoney(cents) };
    return { sources, service, employeeName: [worker.firstName, worker.lastName].filter(Boolean).join(' ') };
  }
}
