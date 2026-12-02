import { randomUUID } from 'node:crypto';
import { Op, DataTypes, Model, Transaction } from 'sequelize';
import { sequelize } from '../../../infra/database';
import { ConflictError, NotFoundError, ValidationError } from '../../../shared/errors/app.error';
import { withTenantTransaction } from '../../../shared/infrastructure/persistence/sequelize-tenant-transaction';
import { withRecordTransaction } from '../../../shared/infrastructure/persistence/sequelize-record-store';
import type { TransactionalAuditPort } from '../../audit/application/ports/audit-engine.ports';
import { businessDate } from '../../../shared/utils/business-date';
import { DocumentModel, DocumentVersionModel } from '../../documents/infrastructure/persistence/models/documents.models';
import { EmployeeProfileSectionModel } from '../../employees/infrastructure/persistence/models/employee-administration.model';
import { EmployeeProfessionalHistoryModel } from '../../employees/infrastructure/persistence/models/employee-professional-history.model';
import { EmployeeModel } from '../../employees/infrastructure/persistence/models/employee.model';
import { OrganizationRecordModel } from '../../organization/infrastructure/persistence/models/organization-record.model';
import { hash } from '../../payroll/domain/payroll-result';
import { allowanceAmountPattern } from '../../salary-structure/domain/recurring-allowance';
import { salaryCents, salaryMoney } from '../../salary-structure/domain/services/salary-component-evaluator.service';
import { CompanyModel } from '../../tenancy/infrastructure/persistence/models/company.model';
import {
  rentDate, rentNameKey, rentPendencies, rentPeriod, rentReference, rentWorkerIncluded, requireRentPackage, requireRentReview,
  validateRentDelivery, type RentAttachment, type RentCenter, type RentConfiguration, type RentReview, type RentSnapshot,
  type RentWorker, type RentWorkerInput,
} from '../domain/rent';

interface RentData {
  configuration?: RentConfiguration;
  workers: Record<string, RentWorkerInput>;
  review?: { hash: string; by: number; at: string; confirmations: RentReview };
  delivery?: { date: string; reference: string; by: number; at: string; snapshot: RentSnapshot };
}

export class RentPreparationModel extends Model {
  declare year: number;
  declare revision: number;
  declare data: RentData;
}

RentPreparationModel.init({
  companyId: { type: DataTypes.INTEGER.UNSIGNED, primaryKey: true, allowNull: false },
  year: { type: DataTypes.INTEGER, primaryKey: true, allowNull: false },
  revision: { type: DataTypes.INTEGER, allowNull: false },
  data: { type: DataTypes.JSON, allowNull: false },
  updatedBy: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false },
}, { sequelize, tableName: 'rent_preparations' });

const value = (input: unknown) => typeof input === 'string' ? input.trim() || undefined : undefined;
const day = (input: Date | string | null) =>
  input instanceof Date && Number.isFinite(+input) ? input.toISOString().slice(0, 10) : value(input);
const available = ['ACTIVE', 'EXPIRED', 'ARCHIVED'];
const asSalary = (input?: string | null) => input != null && allowanceAmountPattern.test(String(input))
  ? salaryMoney(salaryCents(String(input))) : undefined;
const empty = (): RentData => ({ workers: {} });

export class SequelizeRent {
  constructor(private readonly clock = () => new Date(), private readonly audit?: TransactionalAuditPort) {}

  get(companyId: number, year: number) {
    return withTenantTransaction(companyId, async transaction => {
      const company = await this.company(companyId, transaction);
      const row = await RentPreparationModel.findOne({ where: { companyId, year }, transaction });
      return this.view(company, year, row?.data ?? empty(), row?.revision ?? 0, transaction);
    });
  }

  configure(companyId: number, year: number, actor: number, revision: number, configuration: RentConfiguration) {
    return this.change(companyId, year, actor, revision, 'configured', async (data, _company, transaction) => {
      const ids = configuration.centers.map(center => center.id);
      const names = configuration.centers.flatMap(center => center.name ? [rentNameKey(center.name)] : []);
      const organizations = configuration.centers.flatMap(center => center.organizationId ? [center.organizationId] : []);
      this.distinct(ids, 'O identificador do centro físico não pode ser repetido.');
      this.distinct(names, 'O nome do centro físico não pode ser repetido.');
      this.distinct(organizations, 'O estabelecimento só pode corresponder a um centro físico da preparação.');
      if (organizations.length && await OrganizationRecordModel.count({
        where: { companyId, id: organizations, type: 'ESTABLISHMENT' }, transaction,
      }) !== organizations.length) throw new ValidationError('Os centros devem referenciar estabelecimentos da empresa.');
      await this.checkAttachments(companyId, null, configuration.attachments, transaction);
      return { ...data, configuration };
    });
  }

  saveWorker(companyId: number, year: number, actor: number, revision: number, employeeId: string, input: RentWorkerInput) {
    return this.change(companyId, year, actor, revision, 'worker-prepared', async (data, _company, transaction) => {
      const employee = await EmployeeModel.findOne({ where: { companyId, id: employeeId }, transaction });
      if (!employee || !rentWorkerIncluded(rentPeriod(year), day(employee.admissionDate), day(employee.terminationDate)))
        throw new NotFoundError('Trabalhador da preparação RENT');
      const admission = day(employee.admissionDate);
      if (input.admissionDate && rentDate.safeParse(admission).success && input.admissionDate !== admission)
        throw new ValidationError('Corrija na ficha a data de admissão que já está registada.');
      if (input.centerId && data.configuration && !data.configuration.centers.some(center => center.id === input.centerId))
        throw new ValidationError('Atribua um centro da preparação RENT desta empresa.');
      await this.checkAttachments(companyId, employeeId, (input.attachments ?? []).map(item => item.documentId), transaction);
      return { ...data, workers: { ...data.workers, [employeeId]: input } };
    }, employeeId);
  }

  review(companyId: number, year: number, actor: number, revision: number, fingerprint: string, confirmations: RentReview) {
    return this.change(companyId, year, actor, revision, 'reviewed', async (data, company, transaction) => {
      if (!data.configuration) throw new ConflictError('Guarde a configuração do regime anual regular antes da revisão.');
      const snapshot = await this.snapshot(company, year, data, transaction);
      if (hash(snapshot) !== fingerprint) throw new ConflictError('Os dados do RENT mudaram. Recarregue a preparação.');
      return { ...data, review: { hash: fingerprint, by: actor, at: this.clock().toISOString(), confirmations } };
    });
  }

  declareDelivery(companyId: number, year: number, actor: number, revision: number, input: { date: string; reference: string }) {
    return this.change(companyId, year, actor, revision, 'delivery-declared', async (data, company, transaction) => {
      const snapshot = await this.snapshot(company, year, data, transaction);
      const now = this.clock();
      const today = businessDate(now);
      validateRentDelivery(snapshot.period, input.date, today);
      requireRentReview(snapshot, data.review?.hash);
      if (rentPendencies(snapshot, today).length) throw new ConflictError('Resolva as pendências da preparação anual.');
      return { ...data, delivery: { ...input, by: actor, at: now.toISOString(), snapshot } };
    });
  }

  async packet(companyId: number, year: number) {
    const view = await this.get(companyId, year);
    requireRentPackage(view.snapshot, view.pending, view.review?.hash, businessDate(this.clock()));
    return { format: 'PRONTOEQUIPAS_RENT_PREPARATION', version: 1, revision: view.revision,
      ...view.snapshot, review: view.review, delivery: view.delivery };
  }

  private change(companyId: number, year: number, actor: number, revision: number, action: string,
    operation: (data: RentData, company: CompanyModel, transaction: Transaction) => Promise<RentData>, employeeId?: string) {
    return withTenantTransaction(companyId, async transaction => {
      const company = await this.company(companyId, transaction, true);
      const row = await RentPreparationModel.findOne({ where: { companyId, year }, transaction });
      if ((row?.revision ?? 0) !== revision) throw new ConflictError('A revisão do RENT mudou. Recarregue a preparação.');
      if (row?.data.delivery) throw new ConflictError('A entrega deste mapa anual já foi declarada.');
      const data = await operation(row?.data ?? empty(), company, transaction);
      const nextRevision = revision + 1;
      if (row) await row.update({ data, revision: nextRevision, updatedBy: actor }, { transaction });
      else await RentPreparationModel.create({ companyId, year, data, revision: nextRevision, updatedBy: actor }, { transaction });
      const audit = this.audit;
      if (audit) {
        const event = 'rent.' + action;
        await withRecordTransaction(transaction, companyId, context => audit.append({
          eventId: randomUUID(), eventType: event, action: event, category: 'COMPLIANCE', severity: 'MEDIUM',
          scope: 'TENANT', tenantId: String(companyId), actor: { actorType: 'USER', actorId: String(actor) },
          resource: { resourceType: 'rent_preparation', resourceId: String(year), resourceVersion: String(nextRevision) },
          outcome: 'SUCCESS', occurredAt: this.clock().toISOString(), sourceId: 'rent',
          metadata: { year, ...(employeeId && { employeeId }) },
          changes: [{ field: 'revision', before: revision, after: nextRevision }],
        }, context));
      }
      return { year, revision: nextRevision };
    });
  }

  private async company(companyId: number, transaction: Transaction, lock = false) {
    const company = await CompanyModel.findByPk(companyId, { transaction, ...(lock && { lock: transaction.LOCK.UPDATE }) });
    if (!company) throw new NotFoundError('Empresa');
    return company;
  }

  private async view(company: CompanyModel, year: number, data: RentData, revision: number, transaction: Transaction) {
    const snapshot = data.delivery?.snapshot ?? await this.snapshot(company, year, data, transaction);
    const fingerprint = hash(snapshot);
    const today = businessDate(this.clock());
    const pending = rentPendencies(snapshot, today);
    const review = data.review?.hash === fingerprint ? data.review : undefined;
    const delivery = data.delivery && {
      date: data.delivery.date, reference: data.delivery.reference, by: data.delivery.by, at: data.delivery.at,
    };
    return { snapshot, fingerprint, pending, review, delivery, revision,
      status: delivery ? 'DELIVERY_DECLARED' : review && !pending.length && today > snapshot.period.end ? 'READY' : 'PREPARATION',
    };
  }

  private distinct(ids: string[], message: string) {
    if (new Set(ids).size !== ids.length) throw new ValidationError(message);
  }

  private async checkAttachments(companyId: number, employeeId: string | null, ids: string[], transaction: Transaction) {
    this.distinct(ids, 'O anexo não pode ser repetido.');
    if (ids.length && await DocumentModel.count({ where: { companyId, employeeId, id: ids }, transaction }) !== ids.length)
      throw new ValidationError('Os anexos devem pertencer ao titular e à empresa da preparação.');
  }

  private async snapshot(company: CompanyModel, year: number, data: RentData, transaction: Transaction): Promise<RentSnapshot> {
    const companyId = company.id;
    const period = rentPeriod(year);
    const employees = (await EmployeeModel.findAll({
      where: { companyId }, order: [['lastName', 'ASC'], ['firstName', 'ASC'], ['id', 'ASC']], transaction,
    })).filter(worker => rentWorkerIncluded(period, day(worker.admissionDate), day(worker.terminationDate)));
    const employeeIds = employees.map(worker => worker.id);
    const configuration = data.configuration;
    const companyDocuments = configuration?.attachments ?? [];
    const documentIds = [...new Set([...companyDocuments, ...employees.flatMap(worker =>
      (data.workers[worker.id]?.attachments ?? []).map(attachment => attachment.documentId))])];
    const [histories, profiles, establishments, documents] = await Promise.all([
      employeeIds.length ? EmployeeProfessionalHistoryModel.findAll({
        where: { companyId, employeeId: employeeIds, effectiveFrom: { [Op.lte]: period.end } },
        order: [['effectiveFrom', 'DESC'], ['createdAt', 'DESC'], ['id', 'DESC']], transaction,
      }) : [],
      employeeIds.length ? EmployeeProfileSectionModel.findAll({
        where: { companyId, employeeId: employeeIds, section: ['tax', 'address', 'identification'] }, transaction,
      }) : [],
      OrganizationRecordModel.findAll({ where: { companyId, type: 'ESTABLISHMENT' }, order: [['id', 'ASC']], transaction }),
      documentIds.length ? DocumentModel.findAll({ where: { companyId, id: documentIds, status: available }, transaction }) : [],
    ]);
    const versions = documents.flatMap(row => typeof row.data.currentVersionId === 'string' ? [row.data.currentVersionId] : []);
    const versionsById = new Map((versions.length ? await DocumentVersionModel.findAll({
      where: { companyId, id: versions, status: available }, transaction,
    }) : []).map(row => [row.id, row]));
    const documentsById = new Map(documents.map(row => [row.id, row]));
    const attachment = (owner: string | null, documentId: string, kind: string): RentAttachment => {
      const document = documentsById.get(documentId);
      const version = document && versionsById.get(document.data.currentVersionId);
      return document && version && document.employeeId === owner && version.runId === documentId
        ? { documentId, kind, versionId: version.id, name: value(version.data.name) ?? value(document.data.name) ?? null }
        : { documentId, kind, versionId: null, name: null };
    };
    const historiesByWorker = new Map<string, EmployeeProfessionalHistoryModel[]>();
    for (const history of histories) {
      const rows = historiesByWorker.get(history.employeeId) ?? [];
      rows.push(history);
      historiesByWorker.set(history.employeeId, rows);
    }
    const sections = new Map(profiles.map(row => [`${row.employeeId}:${row.section}`, row.content as Record<string, unknown>]));
    const centersByOrganization = new Map(establishments.map(center => [center.id, center]));
    const defaults = establishments.filter(center =>
      rentWorkerIncluded(period, value(center.data.openedAt) ?? center.effectiveFrom ?? undefined,
        value(center.data.closedAt) ?? center.effectiveTo ?? undefined));
    const centers: RentCenter[] = (configuration?.centers ?? defaults.map(center => ({ id: center.id, organizationId: center.id })))
      .map(center => {
        const source = center.organizationId ? centersByOrganization.get(center.organizationId) : undefined;
        return { name: source?.name, address: value(source?.data.address), email: value(source?.data.email),
          phone: value(source?.data.phone), provinceName: value(source?.data.province), municipalityName: value(source?.data.municipality),
          ...center, workerCount: 0 };
      });
    const centerById = new Map(centers.map(center => [center.id, center]));
    const centerByOrganization = new Map(centers.filter(center => center.organizationId).map(center => [center.organizationId, center.id]));
    const workers: RentWorker[] = employees.map(worker => {
      const override = data.workers[worker.id] ?? {};
      const admissionDate = day(worker.admissionDate);
      const terminationDate = day(worker.terminationDate);
      const referenceDate = rentReference(period, terminationDate);
      const history = (historiesByWorker.get(worker.id) ?? []).filter(row => (day(row.effectiveFrom) ?? '9999-12-31') <= referenceDate);
      const professional = history[0];
      const salary = history.find(row => row.baseSalary != null);
      const historicalSalary = asSalary(salary?.baseSalary);
      const address = sections.get(`${worker.id}:address`);
      const tax = sections.get(`${worker.id}:tax`);
      const identification = sections.get(`${worker.id}:identification`)?.entries;
      const document = Array.isArray(identification) && identification.length === 1 ? identification[0] : undefined;
      const establishmentId = professional ? professional.workEstablishmentId : worker.workEstablishmentId;
      const centerId = override.centerId ?? (establishmentId ? centerByOrganization.get(establishmentId) : undefined);
      const center = centerId ? centerById.get(centerId) : undefined;
      if (center) center.workerCount += 1;
      return { nif: value(tax?.nif), niss: value(tax?.socialSecurityNumber), birthDate: day(worker.dateOfBirth),
        address: value(address?.streetAddress), ...override, id: worker.id, name: [worker.firstName, worker.lastName].join(' ').trim(),
        employeeNumber: worker.employeeNumber, archived: Boolean(worker.archivedAt),
        admissionDate: rentDate.safeParse(admissionDate).success ? admissionDate : override.admissionDate ?? admissionDate,
        terminationDate, referenceDate, centerId,
        nationalityName: value(worker.nationality), provinceName: value(address?.province), municipalityName: value(address?.municipality),
        jobTitle: value(professional?.jobTitle), jobCategory: value(professional?.jobCategory),
        salaryHistoryId: salary?.id, salaryEffectiveFrom: salary && day(salary.effectiveFrom), historicalSalary,
        contractSalary: asSalary(override.contractSalary) ?? historicalSalary,
        ...(document || override.document ? { document: { kind: document?.type, number: value(document?.number),
          issuedOn: value(document?.issuedOn), expiresOn: value(document?.expiresOn), ...override.document } } : {}),
        attachments: (override.attachments ?? []).map(item => attachment(worker.id, item.documentId, item.kind)),
      };
    });
    const profile = company.profile;
    const report = { year, period, regime: 'REGULAR_ANNUAL' as const,
      company: { name: company.name, nif: value(company.nif), niss: value(profile?.inssRegistration), address: value(profile?.address),
        email: value(company.email), phone: value(company.phone), provinceName: value(profile?.province),
        municipalityName: value(profile?.municipality), demo: company.isDemo, ...configuration?.company },
      centers, workers, attachments: companyDocuments.map(id => attachment(null, id, 'COMPANY')),
    };
    // Fingerprints must remain identical after a database JSON round trip.
    return JSON.parse(JSON.stringify(report)) as RentSnapshot;
  }
}

export type RentView = Awaited<ReturnType<SequelizeRent['get']>>;
