jest.mock('../../infra/database/sequelize', () => {
  const { Sequelize } = require('sequelize');
  const postgres = process.env.HR_WORKFLOW_TEST_POSTGRES_URL;
  if (postgres) {
    const url = new URL(postgres);
    if (url.hostname !== '127.0.0.1' || url.pathname !== '/hr_workflow_test') {
      throw new Error('Use an isolated local PostgreSQL database named hr_workflow_test.');
    }
    return { sequelize: new Sequelize(postgres, { logging: false }) };
  }
  return { sequelize: new Sequelize({ dialect: 'sqlite', storage: ':memory:', logging: false }) };
});

import { randomUUID } from 'node:crypto';
import { sequelize } from '../../infra/database';
import { SequelizeAbsenceRepository } from '../../modules/attendance/infrastructure/persistence/repositories/sequelize-absence.repository';
import { DocumentsApplicationService } from '../../modules/documents/application/use-cases/documents-application.service';
import { DocumentUploadPort } from '../../modules/documents/application/ports/document.ports';
import { classifyValidity, validityWindow } from '../../modules/documents/domain/document-validity';
import * as documentModels from '../../modules/documents/infrastructure/persistence/models/documents.models';
import { SequelizeDocumentPersistence } from '../../modules/documents/infrastructure/persistence/repositories/sequelize-document-persistence';
import { EmployeeProfileSectionModel } from '../../modules/employees/infrastructure/persistence/models/employee-administration.model';
import { EmployeeModel } from '../../modules/employees/infrastructure/persistence/models/employee.model';
import { SequelizeWorkCalendarReader } from '../../modules/leave/infrastructure/adapters/sequelize-work-calendar-reader';
import { LeaveDaysCalculator } from '../../modules/leave/domain/services/leave-days-calculator.service';
import { SequelizeLeaveRepository } from '../../modules/leave/infrastructure/persistence/repositories/sequelize-leave.repository';
import { SequelizeLeaveWorkUnit } from '../../modules/leave/infrastructure/persistence/repositories/sequelize-leave-work-unit';
import { OrganizationRecordModel } from '../../modules/organization/infrastructure/persistence/models/organization-record.model';
import { CompanyModel } from '../../modules/tenancy/infrastructure/persistence/models/company.model';
import { TEST_MODELS } from '../support/models';

jest.setTimeout(60_000);

let companyId: number;
let otherCompanyId: number;
const employeeId = randomUUID();
const creator = 31;
const reviewer = 32;

beforeAll(async () => {
  for (const model of TEST_MODELS) await model.sync();
  await EmployeeProfileSectionModel.sync();
  for (const model of Object.values(documentModels)) {
    if (model !== documentModels.DocumentsRecordModel) await model.sync();
  }
  const company = await CompanyModel.create({ name: 'HR QA', slug: 'hr-qa', status: 'ACTIVE',
    timezone: 'Africa/Luanda', locale: 'pt-AO', settings: { contractExpirationWindows: [7, 45] } });
  companyId = company.id;
  otherCompanyId = (await CompanyModel.create({ name: 'Other QA', slug: 'other-qa', status: 'ACTIVE',
    timezone: 'Africa/Luanda', locale: 'pt-AO' })).id;
  await EmployeeModel.create({ id: employeeId, companyId, employeeNumber: 'HR-01', firstName: 'Test',
    lastName: 'Employee', admissionDate: new Date('2025-01-01') });
});

afterAll(() => sequelize.close());

it('preserves private document versions, scopes temporary links and alerts only on the current expiry', async () => {
  const bytes = Buffer.from('isolated document');
  const promoted: string[] = [];
  const downloadUrl = jest.fn(async (_key: string, _seconds: number) => 'https://storage.example.test/signed');
  const storage: DocumentUploadPort = {
    createUpload: async input => {
      expect(input).toMatchObject({ companyId, immutable: true });
      return { storageKey: companyId + '/quarantine/' + input.uploadId + '/original', mode: 'SINGLE',
        expiresAt: new Date(Date.now() + 60000).toISOString(), parts: [] };
    },
    completeUpload: async () => ({ sizeBytes: bytes.length, etag: null, contentType: 'text/plain' }),
    readObject: async () => bytes,
    downloadUrl,
    abortUpload: async () => undefined,
    promoteObject: async (_source, destination, verified) => {
      expect(verified?.bytes).toEqual(bytes);
      expect(promoted).not.toContain(destination);
      promoted.push(destination);
    },
    deleteObject: async () => undefined,
  };
  const service = new DocumentsApplicationService(storage, { scan: async () => 'CLEAN' },
    { record: async () => undefined }, new SequelizeDocumentPersistence());
  await service.updatePolicy(companyId, creator, { requireValidation: false });
  const window = validityWindow([45]);
  const yesterday = new Date(Date.parse(window.today) - 86400000).toISOString().slice(0, 10);
  const base = { name: '../documento.txt', mimeType: 'text/plain', sizeBytes: bytes.length };
  await expect(service.createUpload(companyId, creator, { ...base, sizeBytes: 0, idempotencyKey: 'zero-size' })).rejects.toMatchObject({ statusCode: 400 });
  await expect(service.createUpload(companyId, creator, { ...base, sizeBytes: 10 * 1024 * 1024 + 1, idempotencyKey: 'too-large' })).rejects.toMatchObject({ statusCode: 400 });

  const first = await service.createUpload(companyId, creator, { ...base, expiresAt: yesterday, idempotencyKey: 'version-one' });
  await service.completeUpload(companyId, creator, first.sessionId, []);
  const expired = { page: 1, limit: 25, validity: 'EXPIRED' as const };
  expect(await service.list(companyId, expired)).toEqual([expect.objectContaining({ id: first.documentId,
    name: '.._documento.txt', validity: 'EXPIRED' })]);
  await expect(service.download(otherCompanyId, reviewer, first.documentId)).rejects.toMatchObject({ statusCode: 404 });

  const second = await service.createUpload(companyId, creator, { ...base, documentId: first.documentId,
    previousVersionId: first.versionId, expiresAt: window.through, idempotencyKey: 'version-two' });
  await service.completeUpload(companyId, creator, second.sessionId, []);
  expect(promoted).toEqual([first.versionId, second.versionId].map(version =>
    companyId + '/documents/' + first.documentId + '/versions/' + version + '/original.txt'));
  expect(await service.list(companyId, expired)).toEqual([]);
  expect(await service.list(companyId, { ...expired, validity: 'EXPIRING' })).toEqual([
    expect.objectContaining({ id: first.documentId, expiresOn: window.through, validity: 'EXPIRING' }),
  ]);
  expect(await service.versions(companyId, first.documentId)).toEqual([
    expect.objectContaining({ id: second.versionId, previousVersionId: first.versionId, current: true }),
    expect.objectContaining({ id: first.versionId, current: false }),
  ]);
  await expect(service.download(companyId, reviewer, first.documentId)).resolves.toMatchObject({ expiresInSeconds: 60 });
  await service.download(companyId, reviewer, first.documentId, 'DOWNLOAD', first.versionId);
  expect(downloadUrl.mock.calls).toEqual([[promoted[1], 60], [promoted[0], 60]]);
});

it('uses Luanda civil dates for identification alerts, including today and the final day', async () => {
  const window = validityWindow([45]);
  const yesterday = new Date(Date.parse(window.today) - 86400000).toISOString().slice(0, 10);
  await EmployeeProfileSectionModel.create({ companyId, employeeId, section: 'identification', version: 1,
    content: { entries: [{ type: 'BI', expiresOn: window.today }, { type: 'PASSPORT', expiresOn: window.through },
      { type: 'OTHER', expiresOn: yesterday }, { type: 'RESIDENCE_PERMIT' }] } });
  const service = new DocumentsApplicationService({} as DocumentUploadPort, { scan: async () => 'CLEAN' },
    { record: async () => undefined }, new SequelizeDocumentPersistence());
  expect(classifyValidity(null, window).validity).toBe('UNKNOWN');
  expect(validityWindow([7], new Date('2026-11-30T23:30:00Z'))).toMatchObject({ today: '2026-12-01', windowDays: 30 });
  expect(await service.identificationAlerts(companyId, { page: 1, limit: 20 })).toMatchObject({ windowDays: 45, items: [
    { employeeId, type: 'BI', validity: 'EXPIRING' }, { employeeId, type: 'PASSPORT', validity: 'EXPIRING' },
    { employeeId, type: 'OTHER', validity: 'EXPIRED' },
  ] });
  expect(await service.identificationAlerts(otherCompanyId, { page: 1, limit: 20 })).toMatchObject({ items: [] });
});

it('counts company weekdays and holidays and protects inclusive leave and absence conflicts in both directions', async () => {
  const calendarId = randomUUID();
  const calendarRecord = { companyId, status: 'ACTIVE' as const, effectiveTo: null, employeeId: null,
    relatedId: null, percentage: null, version: 1 };
  await OrganizationRecordModel.create({ ...calendarRecord, id: calendarId, type: 'WORK_CALENDAR', code: 'CAL',
    name: 'Company calendar', parentId: null, effectiveFrom: null, data: { workingWeekdays: [1, 2, 3, 4, 5, 7] } });
  await OrganizationRecordModel.create({ ...calendarRecord, id: randomUUID(), type: 'CALENDAR_EXCEPTION', code: 'HOL',
    name: 'Holiday', parentId: calendarId, effectiveFrom: '2026-03-04', data: { dayType: 'HOLIDAY' } });
  const calendar = await new SequelizeWorkCalendarReader().getCalendar(companyId, '2026-03-02', '2026-03-08');
  expect(new LeaveDaysCalculator(calendar).suggestWorkingDays('2026-03-02', '2026-03-08')).toBe(5);
  expect(new LeaveDaysCalculator(calendar).suggestWorkingDays('2026-03-08', '2026-03-08')).toBe(1);

  const work = new SequelizeLeaveWorkUnit();
  const repository = new SequelizeLeaveRepository();
  const account = await work.createAccount({ companyId, employeeId, actorUserId: creator });
  const base = { companyId, employeeId, accountId: account.id, actorUserId: creator, submit: true };
  const first = await work.createRequest({ ...base, segments: [
    { startDate: '2026-12-30', endDate: '2027-01-04', calculatedDays: 4 },
  ] });
  await expect(work.createRequest({ ...base, segments: [
    { startDate: '2027-01-04', endDate: '2027-01-05', calculatedDays: 2 },
  ] })).rejects.toMatchObject({ statusCode: 409 });
  const absence = new SequelizeAbsenceRepository();
  const absenceInput = { reason: 'Test absence', startDate: '2026-12-30', endDate: '2026-12-30', duration: '1',
    unit: 'DAYS' as const, qualification: 'UNCLASSIFIED' as const, effect: 'UNCONFIRMED' as const, attachmentIds: [] };
  const registered = await absence.save(companyId, creator, employeeId, absenceInput);
  const decision = { companyId, requestId: first.id, expectedVersion: first.version, actorUserId: reviewer };
  await expect(work.approveRequest(decision)).rejects.toMatchObject({ statusCode: 409 });
  await absence.decide(companyId, reviewer, registered.id, registered.version, 'CANCELLED');
  const approved = await work.approveRequest(decision);
  await expect(absence.save(companyId, creator, employeeId, absenceInput)).rejects.toMatchObject({ statusCode: 409 });
  expect(await repository.getBalance(companyId, account.id, 2026)).toMatchObject({
    entitled: 0, approvedDays: 4, available: -4,
  });
  expect(await repository.getBalance(companyId, account.id, 2027)).toMatchObject({ approvedDays: 0, available: 0 });
  await work.accrueEntitlement({ companyId, accountId: account.id, actorUserId: creator,
    accrualPeriodStart: '2026-01-01', accrualPeriodEnd: '2026-12-31', days: 8 });
  await work.adjustBalance({ companyId, accountId: account.id, actorUserId: creator, year: 2026,
    days: -2, reason: 'Test adjustment' });
  expect(await repository.getBalance(companyId, account.id, 2026)).toMatchObject({
    entitled: 8, adjusted: -2, approvedDays: 4, available: 2,
  });
  await work.cancelRequest({ ...decision, expectedVersion: approved.version });
  expect(await repository.getBalance(companyId, account.id, 2026)).toMatchObject({ approvedDays: 0, available: 6 });
  await expect(absence.save(companyId, creator, employeeId, absenceInput)).resolves.toMatchObject({ status: 'PENDING' });
});

