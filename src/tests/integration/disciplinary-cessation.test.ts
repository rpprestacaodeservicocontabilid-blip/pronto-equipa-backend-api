import express from 'express';
import request from 'supertest';
import { randomUUID } from 'node:crypto';
import { DataTypes, QueryTypes } from 'sequelize';
import { sequelize } from '../../infra/database';
import { CompanyModel } from '../../modules/tenancy/infrastructure/persistence/models/company.model';
import { CompanyMemberModel } from '../../modules/tenancy/infrastructure/persistence/models/company-member.model';
import { UserModel } from '../../modules/user/infrastructure/persistence/models/user.model';
import { RoleModel } from '../../modules/user/infrastructure/persistence/models/role.model';
import { EmployeeModel } from '../../modules/employees/infrastructure/persistence/models/employee.model';
import { EmployeeProfessionalHistoryModel } from '../../modules/employees/infrastructure/persistence/models/employee-professional-history.model';
import { createDisciplinaryRoutes } from '../../modules/disciplinary/presentation/disciplinary.routes';
import { SequelizeDisciplinaryCases } from '../../modules/disciplinary/infrastructure/sequelize-disciplinary-cases';
import { createCessationRoutes } from '../../modules/cessation/presentation/cessation.routes';
import { CessationPreparationModel } from '../../modules/cessation/infrastructure/sequelize-cessation-preparations';
import { SequelizeLegalRulesRepository } from '../../modules/legal-rules/infrastructure/persistence/sequelize-legal-rules.repository';
import { hashLegalRules } from '../../modules/legal-rules/domain/legal-rule-set';
import { AO_2026_ENGINE, ao2026Definition } from '../../modules/payroll-engine/domain/rules/ao-2026';
import { PayrollPeriodModel, PayrollRunModel } from '../../modules/payroll/infrastructure/persistence/models/payroll.models';
import { AppError } from '../../shared/errors/app.error';
import { resetTestDatabase } from '../support/database';

jest.setTimeout(90000);

describe('Disciplinary proceedings and cessation through the API', () => {
  let companyId: number, foreignId: number, admin: number, other: number;
  const employeeId = randomUUID();
  const app = express();
  const actions: string[] = [];
  app.use(express.json());
  app.use((req, _res, next) => {
    req.tenant = { companyId: req.header('X-Other-Tenant') ? foreignId : companyId } as typeof req.tenant;
    req.user = { userId: req.header('X-Non-Administrator') ? other : admin } as typeof req.user;
    next();
  });
  const setup = {
    audit: { record: async (event: { action: string }) => { actions.push(event.action); } },
    requirePermission: (permission: string): express.RequestHandler => (req, res, next) => {
      if (!(req.header('X-Test-Grants') ?? '').split(',').includes(permission)) { res.sendStatus(403); return; }
      next();
    },
  };
  app.use('/disciplinary', createDisciplinaryRoutes(setup, new SequelizeDisciplinaryCases(() => new Date('2026-12-01T12:00:00Z'))));
  app.use('/contract-cessations', createCessationRoutes(setup));
  const errorHandler: express.ErrorRequestHandler = (error, _req, res, _next) =>
    res.status(error instanceof AppError ? error.statusCode : 500).json({ message: error.message });
  app.use(errorHandler);

  beforeAll(async () => {
    if (sequelize.getDialect() !== 'sqlite' || process.env.NODE_ENV !== 'test') throw new Error('Isolated SQLite required.');
    await resetTestDatabase();
    await require('../../infra/database/migrations/20261201000001-create-disciplinary-cases.js').up(sequelize.getQueryInterface(), { ...DataTypes, QueryTypes });
    const { DisciplinaryRevisionModel } = await import('../../modules/disciplinary/infrastructure/disciplinary-models');
    await DisciplinaryRevisionModel.sync();
    await EmployeeProfessionalHistoryModel.sync();
    await CessationPreparationModel.sync();
    const makeCompany = (slug: string) => CompanyModel.create({ name: slug, slug, status: 'ACTIVE', timezone: 'Africa/Luanda', locale: 'pt-AO' });
    companyId = (await makeCompany('hr-proceedings')).id;
    foreignId = (await makeCompany('foreign-proceedings')).id;
    const makeActor = async (name: string) => {
      const role = await RoleModel.findOne({ where: { name, companyId: null } });
      const user = await UserModel.create({ name, email: name + '@hr-proceedings.test', status: 'ACTIVE', type: 'PLAYER' });
      await CompanyMemberModel.create({ companyId, userId: user.id, roleId: role!.id, status: 'ACTIVE' });
      return user.id;
    };
    admin = await makeActor('ADMIN');
    other = await makeActor('TEAM_OWNER');
    await EmployeeModel.create({ id: employeeId, companyId, employeeNumber: 'PE-001', firstName: 'Ana', lastName: 'Teste',
      admissionDate: new Date('2021-01-01'), status: 'ACTIVE' });
    await EmployeeProfessionalHistoryModel.create({ companyId, employeeId, effectiveFrom: new Date('2026-01-01'),
      baseSalary: '300000.00', departmentId: null, jobTitle: 'Técnica', jobCategory: null, createdAt: new Date() });
  });

  test('versions the disciplinary case, enforces administrator decisions and preserves document snapshots', async () => {
    const grants = 'disciplinary:read,disciplinary:manage,disciplinary:decide';
    const body = { employeeId, openedOn: '2026-11-03', factsOn: '2026-11-02', knownOn: '2026-11-03',
      facts: 'Relato e evidência da ocorrência.', qualification: 'Em apreciação', holidays: ['2026-11-05'],
      calendarConfirmed: true, vacationConfirmed: true };
    const opened = await request(app).post('/disciplinary').set('X-Test-Grants', grants).send(body);
    expect(opened.status).toBe(201);
    const path = '/disciplinary/' + opened.body.data.id;
    expect((await request(app).get(path).set('X-Test-Grants', grants).set('X-Other-Tenant', 'yes')).status).toBe(404);
    const change = (suffix: string) => request(app).post(path + suffix).set('X-Test-Grants', grants);
    expect((await change('/documents').send({ expectedVersion: 1, kind: 'DECISION' })).status).toBe(409);
    const delivered = await change('/deliver').send({ expectedVersion: 1, deliveryOn: '2026-11-04', interviewOn: '2026-11-12',
      interviewTime: '10:00', location: 'Luanda', method: 'RECEIPT', vacationConfirmed: true });
    expect(delivered.body.data).toMatchObject({ version: 2, status: 'SUMMONS_DELIVERED' });
    const note = { expectedVersion: 2, occurredOn: '2026-11-12', outcome: 'ADJOURNED', notes: 'Reagendada para o dia seguinte.' };
    expect((await change('/interview-notes').send({ ...note, expectedVersion: 1 })).status).toBe(409);
    expect((await change('/interview-notes').send(note)).body.data).toMatchObject({ version: 3, status: 'SUMMONS_DELIVERED' });
    const interview = await change('/interview').send({ expectedVersion: 3, heldOn: '2026-11-13', defense: 'Defesa do trabalhador apresentada.',
      evidence: 'Recebidos os documentos indicados.', participants: 'Ana e Rui', minutesWritten: true, minutesSigned: true });
    expect(interview.body.data).toMatchObject({ version: 4, status: 'INTERVIEW_RECORDED' });
    const decision = { expectedVersion: 4, decidedOn: '2026-11-19', provenFacts: 'Factos confirmados',
      reasoning: 'Prova revista', outcome: 'Decisão registada', responsible: 'Ana Teste' };
    expect((await change('/decision').set('X-Non-Administrator', 'yes').send(decision)).status).toBe(403);
    expect((await change('/decision').send(decision)).body.data).toMatchObject({ version: 5, status: 'DECISION_RECORDED' });
    expect((await change('/archive').send({ expectedVersion: 5, reason: 'Tentativa depois da decisão' })).status).toBe(409);
    const snapshot = await change('/documents').send({ expectedVersion: 5, kind: 'DECISION' });
    expect(snapshot.status).toBe(201);
    const url = path + '/documents/' + snapshot.body.data.id;
    const file = await request(app).get(url).query({ format: 'PDF' }).set('X-Test-Grants', grants);
    expect(file.status).toBe(200);
    expect(file.headers['cache-control']).toBe('no-store');
    const communication = { expectedVersion: 5, communicatedOn: '2026-11-24', method: 'RECEIPT', evidence: 'Recibo confirmado',
      unionReview: { status: 'NOT_APPLICABLE', reason: 'Revisto pelo responsável' } };
    expect((await change('/communication').send(communication)).body.data).toMatchObject({ version: 6, status: 'COMMUNICATION_COMPLETED' });
    const history = await request(app).get(path + '/revisions').set('X-Test-Grants', grants);
    expect(history.body.data.rows.map((row: { caseVersion: number }) => row.caseVersion)).toEqual([6, 5, 4, 3, 2, 1]);
    expect(actions).toContain('disciplinary.communication-completed');
    expect((await EmployeeModel.findOne({ where: { companyId, id: employeeId } }))?.status).toBe('ACTIVE');
  });

  test('calculates cessation, saves the reviewed hash and blocks a PDF after monthly history changes', async () => {
    const rules = { ...ao2026Definition, compatibility: { engineVersions: [AO_2026_ENGINE] } };
    const legal = jest.spyOn(SequelizeLegalRulesRepository.prototype, 'resolve').mockResolvedValue({
      ruleSetId: 'ao-2026', version: '1', status: 'PUBLISHED', effectiveFrom: '2026-01-01', effectiveTo: '2026-12-31',
      sourceReference: 'fixture', integrityHash: hashLegalRules(rules), rules,
    } as Awaited<ReturnType<SequelizeLegalRulesRepository['resolve']>>);
    try {
      const path = '/contract-cessations/' + employeeId + '/2026-11-30';
      const grant = 'cessation:manage';
      expect((await request(app).get(path + '/context')).status).toBe(403);
      const loaded = await request(app).get(path + '/context').set('X-Test-Grants', grant);
      expect(loaded.body.data).toMatchObject({ revision: 0, sources: { base: '300000.00' } });
      const { admissionDate, salaryHistoryId, base } = loaded.body.data.sources;
      const gross = { reason: 'WRITTEN_AGREEMENT', agreementAmount: '200000.00', effectiveMonths: 0,
        documentationBasis: 'Acordo e termo de revisão arquivados.', documents: ['AC/001'],
        confirmations: { procedure: true, seniority: true, effectiveService: true, vacation: true, paymentsReconciled: true, notice: true, documents: true },
        vacation: { vestedDays: '0', proportionalDays: '0', dailyValue: '0' }, vacationGratuity: { percentage: '50', paid: '0' },
        christmasGratuity: { percentage: '50', paid: '0' }, unpaidGrossWages: '0', otherCredits: '0', noticeToWorker: '0', employerCredit: '0' };
      const saved = await request(app).put(path).set('X-Test-Grants', grant)
        .send({ expectedRevision: 0, confirmedSources: { admissionDate, salaryHistoryId, base }, input: gross });
      expect(saved.body.data.preparation).toMatchObject({ revision: 1, result: { grossTotal: '200000.00' } });
      const input = { month: '2026-11', taxTreatment: 'NORMAL_GROUP_A', regime: 'GENERAL',
        confirmations: { period: true, nature: true, completePriorHistory: true, noDuplicateCredits: true },
        excludedCases: { personalExemption: false, specialTaxDecision: false, garnishment: false, previouslyDeclaredWages: false, splitCompetences: false },
        otherCredits: { type: 'NONE' }, otherDeductions: { amount: '0' } };
      const command = { expectedRevision: 1, input };
      const preview = await request(app).post(path + '/net/preview').set('X-Test-Grants', grant).send(command);
      expect(preview.body.data?.fiscalMemory).toMatchObject({ result: { net: '174460.00', current: { inssEmployer: '16000.00' } } });
      const calculationHash = preview.body.data.fiscalMemory.calculationHash;
      expect((await request(app).post(path + '/net').set('X-Test-Grants', grant).send({ ...command, calculationHash: '0'.repeat(64) })).status).toBe(409);
      const net = await request(app).post(path + '/net').set('X-Test-Grants', grant).send({ ...command, calculationHash });
      expect(net.body.data.preparation).toMatchObject({ revision: 2, kind: 'NET_CESSATION' });
      const pdf = () => request(app).get(path + '/net/pdf').query({ revision: 2 }).set('X-Test-Grants', grant);
      expect((await pdf()).headers['content-type']).toContain('application/pdf');
      const period = await PayrollPeriodModel.create({ id: randomUUID(), companyId, startDate: '2026-11-01', endDate: '2026-11-30',
        paymentDate: '2026-11-30', status: 'OPEN', version: 1, createdBy: admin });
      await PayrollRunModel.create({ id: randomUUID(), companyId, periodId: period.id, runType: 'REGULAR', executionScope: 'COLLECTIVE',
        employeeIds: [employeeId], status: 'DRAFT', version: 1, year: 2026, month: 11, sequence: 1,
        createdBy: admin, idempotencyKey: randomUUID(), requestHash: 'changed-history' });
      expect((await pdf()).status).toBe(409);
    } finally { legal.mockRestore(); }
  });
});
