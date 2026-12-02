import { randomUUID } from 'node:crypto';
import { ENV } from '../../config/env';
import { sequelize } from '../../infra/database';
import type { TransactionalAuditPort } from '../../modules/audit/application/ports/audit-engine.ports';
import { EmployeeProfileSectionModel } from '../../modules/employees/infrastructure/persistence/models/employee-administration.model';
import { EmployeeProfessionalHistoryModel } from '../../modules/employees/infrastructure/persistence/models/employee-professional-history.model';
import { EmployeeModel } from '../../modules/employees/infrastructure/persistence/models/employee.model';
import { OrganizationRecordModel } from '../../modules/organization/infrastructure/persistence/models/organization-record.model';
import { RentPreparationModel, SequelizeRent } from '../../modules/rent/infrastructure/sequelize-rent';
import { CompanyModel } from '../../modules/tenancy/infrastructure/persistence/models/company.model';

describe('RENT annual persistence', () => {
  let company: CompanyModel;
  let other: CompanyModel;
  const workerId = randomUUID();
  const audit = { append: jest.fn() } satisfies TransactionalAuditPort;
  const service = new SequelizeRent(() => new Date('2026-12-01T12:00:00Z'), audit);
  const year = 2026;
  const actor = 8;
  const configuration = { regime: 'REGULAR_ANNUAL' as const, company: {}, centers: [], attachments: [] };
  const confirmations = { companyInInefop: true, workers: true, attachments: true, centers: true } as const;

  beforeAll(async () => {
    if (ENV.NODE_ENV !== 'test' || sequelize.getDialect() !== 'sqlite' || ENV.DB.STORAGE !== ':memory:')
      throw new Error('Isolated in-memory SQLite is required.');
    for (const model of [CompanyModel, EmployeeModel, EmployeeProfessionalHistoryModel,
      EmployeeProfileSectionModel, OrganizationRecordModel, RentPreparationModel]) await model.sync();
    const makeCompany = (slug: string) => CompanyModel.create({ name: slug, slug, status: 'ACTIVE', timezone: 'Africa/Luanda', locale: 'pt-AO' });
    company = await makeCompany('rent-first');
    other = await makeCompany('rent-second');
    await EmployeeModel.create({ id: workerId, companyId: company.id, employeeNumber: 'R-01', firstName: 'Ana', lastName: 'Teste',
      admissionDate: new Date('2020-01-01'), terminationDate: new Date('2025-07-01'),
      archivedAt: new Date('2025-07-01'), status: 'TERMINATED' });
    for (const [effectiveFrom, baseSalary] of [['2025-04-01', '250000.00'], ['2025-08-01', '300000.00']]) {
      await EmployeeProfessionalHistoryModel.create({ companyId: company.id, employeeId: workerId,
        effectiveFrom: new Date(effectiveFrom), baseSalary, departmentId: null, jobTitle: 'Técnica',
        jobCategory: null, createdAt: new Date() });
    }
  });

  afterAll(() => sequelize.close());

  test('uses historical salary, rejects stale edits and blocks delivery with unresolved pendencies', async () => {
    const open = await service.get(company.id, year);
    expect(open.snapshot.workers).toHaveLength(1);
    expect(open.snapshot.workers[0]).toMatchObject({ id: workerId, archived: true,
      referenceDate: '2025-07-01', historicalSalary: '250000.00', contractSalary: '250000.00' });
    expect(open.snapshot.workers[0].totalRemuneration).toBeUndefined();
    expect((await service.get(other.id, year)).snapshot.workers).toEqual([]);
    await expect(service.saveWorker(other.id, year, actor, 0, workerId, {})).rejects.toThrow();
    await service.configure(company.id, year, actor, 0, configuration);
    await expect(service.configure(company.id, year, actor, 0, configuration)).rejects.toThrow(/revisão/);
    const configured = await service.get(company.id, year);
    await service.review(company.id, year, actor, configured.revision, configured.fingerprint, confirmations);
    await expect(service.declareDelivery(company.id, year, actor, 2, { date: '2026-04-01', reference: 'TEST-01' }))
      .rejects.toThrow(/pendências/);
    await expect(service.packet(company.id, year)).rejects.toThrow(/pendências/);
    expect(await service.get(company.id, year)).toMatchObject({ revision: 2, status: 'PREPARATION' });
    expect(audit.append).toHaveBeenCalledWith(expect.objectContaining({
      action: 'rent.reviewed', tenantId: String(company.id), actor: { actorType: 'USER', actorId: String(actor) },
      resource: { resourceType: 'rent_preparation', resourceId: String(year), resourceVersion: '2' },
    }), expect.anything());
  });

  test('rolls back the new revision when audit persistence fails', async () => {
    audit.append.mockRejectedValueOnce(new Error('Audit unavailable'));
    await expect(service.configure(other.id, year, actor, 0, configuration)).rejects.toThrow('Audit unavailable');
    expect((await service.get(other.id, year)).revision).toBe(0);
  });
});
