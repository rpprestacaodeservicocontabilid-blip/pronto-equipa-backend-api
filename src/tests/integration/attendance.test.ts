import { randomUUID } from 'crypto';
import request from 'supertest';
import { app } from '../../main/app';
import { sequelize } from '../../infra/database';
import { AttendanceRecordModel } from '../../modules/attendance/infrastructure/persistence/models/attendance-record.model';
import { readMonthlyAbsencePlan, withAbsenceTenant } from '../../modules/attendance/infrastructure/persistence/repositories/sequelize-absence.repository';
import { EmploymentContractModel } from '../../modules/contracts/infrastructure/persistence/models/employment-contract.model';
import { OrganizationRecordModel } from '../../modules/organization/infrastructure/persistence/models/organization-record.model';
import { CompanyMemberModel } from '../../modules/tenancy/infrastructure/persistence/models/company-member.model';
import { EmployeeModel } from '../../modules/employees/infrastructure/persistence/models/employee.model';
import { PermissionModel } from '../../modules/user/infrastructure/persistence/models/permission.model';
import { RoleModel } from '../../modules/user/infrastructure/persistence/models/role.model';
import { RolePermissionModel } from '../../modules/auth/infrastructure/persistence/models/role-permission.model';
import { createActor, TestActor } from '../support/auth';
import { resetTestDatabase } from '../support/database';

jest.setTimeout(60_000);

const auth = (actor: TestActor): [string, string] => ['Authorization', actor.authorization];
const tenant = (companyId: number | string): [string, string] => [
  'X-Company-Id',
  String(companyId),
];

describe('Attendance module', () => {
  let actor: TestActor;
  let reviewer: TestActor;
  let outsider: TestActor;
  let companyId: number;
  let employeeId: string;

  beforeAll(async () => {
    await resetTestDatabase();
    actor = await createActor({ name: 'Attendance operator' });
    reviewer = await createActor({ name: 'Attendance reviewer' });
    outsider = await createActor({ name: 'Attendance outsider' });
    const company = await request(app)
      .post('/api/v1/companies')
      .set(...auth(actor))
      .send({ name: 'Attendance Tenant' });
    expect(company.status).toBe(201);
    companyId = company.body.data.id;

    const role = await RoleModel.create({
      name: 'Attendance manager',
      description: 'Attendance integration test',
      isSystem: false,
      companyId,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    const permissionNames = [
      'attendance.punches.create',
      'attendance.punches.read',
      'attendance.days.calculate',
      'attendance.days.read',
      'attendance.corrections.create',
      'attendance.corrections.read',
      'attendance.corrections.decide',
      'attendance.periods.manage',
      'attendance.periods.read',
      'attendance.periods.close',
      'attendance.imports.create',
      'attendance.reports.read',
      'attendance.absences.read',
      'attendance.absences.manage',
      'attendance.absences.decide',
      'attendance.absences.confer',
      'leave.requests.create',
      'leave.requests.submit',
      'leave.requests.approve',
      'leave.requests.reject',
      'leave.requests.cancel',
      'leave.accounts.read',
    ];
    const permissions = await PermissionModel.findAll({ where: { name: permissionNames } });
    await RolePermissionModel.bulkCreate(
      permissions.map((permission) => ({
        roleId: role.id,
        permissionId: permission.id,
        createdAt: new Date(),
      })),
    );
    await CompanyMemberModel.update(
      { roleId: role.id },
      { where: { companyId, userId: actor.userId } },
    );
    await CompanyMemberModel.create({
      companyId,
      userId: reviewer.userId,
      roleId: role.id,
      status: 'ACTIVE',
      invitedBy: actor.userId,
      joinedAt: new Date(),
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    employeeId = randomUUID();
    await EmployeeModel.create({
      id: employeeId,
      companyId,
      employeeNumber: 'ATT-001',
      firstName: 'Ana',
      lastName: 'Manuel',
      dateOfBirth: null,
      nationality: null,
      email: null,
      phone: null,
      admissionDate: new Date('2024-01-01T00:00:00.000Z'),
      departmentId: null,
      jobTitle: null,
      jobCategory: null,
      status: 'ACTIVE',
      terminationDate: null,
      terminationReason: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
  });

  it('keeps punch records tenant-scoped, idempotent and immutable through correction and period close', async () => {
    const denied = await request(app)
      .get('/api/v1/attendance/punches')
      .set(...auth(outsider))
      .set(...tenant(companyId));
    expect(denied.status).toBe(403);

    const punchIn = await request(app)
      .post('/api/v1/attendance/punches')
      .set(...auth(actor))
      .set(...tenant(companyId))
      .send({
        employeeId,
        punchType: 'IN',
        occurredAt: '2026-03-02T08:00:00.000Z',
        idempotencyKey: 'attendance-in-1',
      });
    expect(punchIn.status).toBe(201);

    const duplicate = await request(app)
      .post('/api/v1/attendance/punches')
      .set(...auth(actor))
      .set(...tenant(companyId))
      .send({
        employeeId,
        punchType: 'IN',
        occurredAt: '2026-03-02T08:00:00.000Z',
        idempotencyKey: 'attendance-in-1',
      });
    expect(duplicate.status).toBe(201);
    const conflictingRetry = await request(app)
      .post('/api/v1/attendance/punches')
      .set(...auth(actor))
      .set(...tenant(companyId))
      .send({
        employeeId,
        punchType: 'IN',
        occurredAt: '2026-03-02T08:01:00.000Z',
        idempotencyKey: 'attendance-in-1',
      });
    expect(conflictingRetry.status).toBe(409);

    const punchOut = await request(app)
      .post('/api/v1/attendance/punches')
      .set(...auth(actor))
      .set(...tenant(companyId))
      .send({
        employeeId,
        punchType: 'OUT',
        occurredAt: '2026-03-02T16:00:00.000Z',
        idempotencyKey: 'attendance-out-1',
      });
    expect(punchOut.status).toBe(201);

    const calculated = await request(app)
      .post('/api/v1/attendance/days/recalculate')
      .set(...auth(actor))
      .set(...tenant(companyId))
      .send({ employeeId, workDate: '2026-03-02' });
    expect(calculated.status).toBe(200);
    expect(calculated.body.data.data.workedMinutes).toBe(480);

    const correction = await request(app)
      .post(`/api/v1/attendance/punches/${punchIn.body.data.id}/corrections`)
      .set(...auth(actor))
      .set(...tenant(companyId))
      .send({ occurredAt: '2026-03-02T07:55:00.000Z', reason: 'Correct device time' });
    expect(correction.status).toBe(201);

    const selfApproval = await request(app)
      .post(`/api/v1/attendance/corrections/${correction.body.data.id}/decision`)
      .set(...auth(actor))
      .set(...tenant(companyId))
      .send({ decision: 'APPROVED' });
    expect(selfApproval.status).toBe(403);

    const approved = await request(app)
      .post(`/api/v1/attendance/corrections/${correction.body.data.id}/decision`)
      .set(...auth(reviewer))
      .set(...tenant(companyId))
      .send({ decision: 'APPROVED' });
    expect(approved.status).toBe(200);
    expect(await AttendanceRecordModel.count({ where: { companyId } })).toBe(3);

    const recalculated = await request(app)
      .post('/api/v1/attendance/days/recalculate')
      .set(...auth(actor))
      .set(...tenant(companyId))
      .send({ employeeId, workDate: '2026-03-02' });
    expect(recalculated.body.data.data.workedMinutes).toBe(485);

    for (const [punchType, occurredAt, idempotencyKey] of [
      ['BREAK_START', '2026-03-02T12:00:00.000Z', 'attendance-break-start'],
      ['BREAK_END', '2026-03-02T12:30:00.000Z', 'attendance-break-end'],
    ]) {
      const additionalPunch = await request(app)
        .post('/api/v1/attendance/punches')
        .set(...auth(actor))
        .set(...tenant(companyId))
        .send({ employeeId, punchType, occurredAt, idempotencyKey });
      expect(additionalPunch.status).toBe(201);
    }

    const period = await request(app)
      .post('/api/v1/attendance/periods')
      .set(...auth(actor))
      .set(...tenant(companyId))
      .send({ startDate: '2026-03-01', endDate: '2026-03-31' });
    expect(period.status).toBe(201);
    const validated = await request(app)
      .post(`/api/v1/attendance/periods/${period.body.data.id}/validate`)
      .set(...auth(actor))
      .set(...tenant(companyId));
    expect(validated.status).toBe(200);
    expect(validated.body.data.readyToClose).toBe(false);
    expect(validated.body.data.staleDays).toBe(1);
    const refreshedDay = await request(app)
      .post('/api/v1/attendance/days/recalculate')
      .set(...auth(actor))
      .set(...tenant(companyId))
      .send({ employeeId, workDate: '2026-03-02' });
    expect(refreshedDay.body.data.data.workedMinutes).toBe(455);
    const ready = await request(app)
      .post(`/api/v1/attendance/periods/${period.body.data.id}/validate`)
      .set(...auth(actor))
      .set(...tenant(companyId));
    expect(ready.body.data.readyToClose).toBe(true);
    const closed = await request(app)
      .post(`/api/v1/attendance/periods/${period.body.data.id}/close`)
      .set(...auth(actor))
      .set(...tenant(companyId));
    expect(closed.status).toBe(200);
    const rectification = await request(app)
      .post(`/api/v1/attendance/periods/${period.body.data.id}/rectifications`)
      .set(...auth(reviewer))
      .set(...tenant(companyId))
      .send({
        recordId: punchIn.body.data.id,
        occurredAt: '2026-03-02T07:50:00.000Z',
        reason: 'Correct after close',
      });
    expect(rectification.status).toBe(201);
    const approvedRectification = await request(app)
      .post(`/api/v1/attendance/corrections/${rectification.body.data.id}/approve`)
      .set(...auth(actor))
      .set(...tenant(companyId));
    expect(approvedRectification.status).toBe(200);
    const snapshots = await request(app)
      .get(`/api/v1/attendance/periods/${period.body.data.id}/snapshots`)
      .set(...auth(actor))
      .set(...tenant(companyId));
    expect(snapshots.status).toBe(200);
    expect(snapshots.body.data[0].data.days[0].data.workedMinutes).toBe(455);

    const afterClose = await request(app)
      .post('/api/v1/attendance/punches')
      .set(...auth(actor))
      .set(...tenant(companyId))
      .send({
        employeeId,
        punchType: 'IN',
        occurredAt: '2026-03-02T08:01:00.000Z',
        idempotencyKey: 'late-attendance-in',
      });
    expect(afterClose.status).toBe(409);

    const imported = await request(app)
      .post('/api/v1/attendance/punches/import')
      .set(...auth(actor))
      .set(...tenant(companyId))
      .send({
        batchKey: 'attendance-import-1',
        rows: [
          {
            employeeId,
            punchType: 'IN',
            occurredAt: '2026-04-02T08:00:00.000Z',
          },
          {
            employeeId: randomUUID(),
            punchType: 'OUT',
            occurredAt: '2026-04-02T16:00:00.000Z',
          },
        ],
      });
    expect(imported.status).toBe(200);
    expect(imported.body.data.batch.status).toBe('COMPLETED_WITH_ERRORS');
    expect(imported.body.data.items).toHaveLength(2);
    expect(imported.body.data.items[1].status).toBe('ERROR');

    const report = await request(app)
      .get('/api/v1/attendance/reports/summary')
      .query({ from: '2026-03-01', to: '2026-03-31' })
      .set(...auth(actor))
      .set(...tenant(companyId));
    expect(report.status).toBe(200);
    expect(report.body.data.dayCount).toBe(1);
  });

  it('checks inclusive leave conflicts and annual balances through the API', async () => {
    await EmploymentContractModel.create({
      id: randomUUID(), companyId, employeeId, contractNumber: 'LEAVE-01', typeCode: 'PERMANENT',
      startDate: '2026-01-01', endDate: null, currency: 'AOA', salaryAmount: null, status: 'ACTIVE',
      terms: {}, version: 1, legalRuleVersionId: null,
    });
    const calendarId = randomUUID();
    const scheduleId = randomUUID();
    const org = { companyId, name: 'Leave test', status: 'ACTIVE' as const, parentId: null, relatedId: null,
      employeeId: null, percentage: null, effectiveFrom: '2026-01-01', effectiveTo: null, version: 1 };
    await OrganizationRecordModel.bulkCreate([
      { ...org, id: calendarId, type: 'WORK_CALENDAR', code: 'LEAVE-CALENDAR',
        data: { workingWeekdays: [1, 2, 3, 4, 5] } },
      { ...org, id: randomUUID(), type: 'CALENDAR_EXCEPTION', code: 'LEAVE-HOLIDAY', parentId: calendarId,
        effectiveFrom: '2027-01-01', data: { dayType: 'HOLIDAY' } },
      { ...org, id: scheduleId, type: 'WORK_SCHEDULE', code: 'LEAVE-SCHEDULE',
        data: { shifts: [{ weekday: 1, startTime: '08:00', endTime: '16:00' }] } },
      { ...org, id: randomUUID(), type: 'SCHEDULE_ASSIGNMENT', code: 'LEAVE-SHIFT', relatedId: scheduleId,
        data: { targetType: 'EMPLOYEE', targetId: employeeId } },
    ]);
    const startDate = '2026-12-28';
    const endDate = '2027-01-03';
    const payload = { employeeId, startDate, endDate, days: 5, observations: 'Confirmado pelo RH' };
    const submit = (body = payload) => request(app).post('/api/v1/leave/requests')
      .set(...auth(actor)).set(...tenant(companyId)).send(body);
    const decision = (row: { id: string; version: number }, action: string, comments?: string) =>
      request(app).post(`/api/v1/leave/requests/${row.id}/${action}`)
        .set(...auth(reviewer)).set(...tenant(companyId)).send({ expectedVersion: row.version, comments });
    const balance = (id: string, year: number) => request(app).get(`/api/v1/leave/accounts/${id}/balance`)
      .query({ year }).set(...auth(actor)).set(...tenant(companyId));
    const calculate = () => request(app).post('/api/v1/attendance/days/recalculate')
      .set(...auth(actor)).set(...tenant(companyId)).send({ employeeId, workDate: startDate });

    const suggestion = await request(app).get('/api/v1/leave/requests/suggest-days')
      .query({ startDate, endDate }).set(...auth(actor)).set(...tenant(companyId));
    expect(suggestion.body).toMatchObject({ success: true, data: { suggestedDays: 4 } });
    expect((await submit({ ...payload, endDate: '2026-12-27' })).status).toBe(400);

    const submitted = await submit();
    expect(submitted.body).toMatchObject({ success: true, data: {
      status: 'PENDING_APPROVAL', requestedDays: 5, reason: payload.observations,
    } });
    expect((await submit({ ...payload, startDate: endDate, endDate: '2027-01-04', days: 1 })).status).toBe(409);
    const approved = await decision(submitted.body.data, 'approve');
    expect(approved.body).toMatchObject({ success: true, data: { status: 'APPROVED' } });
    expect((await balance(approved.body.data.accountId, 2026)).body.data)
      .toMatchObject({ year: 2026, entitled: 0, approvedDays: 5, available: -5 });
    expect((await balance(approved.body.data.accountId, 2027)).body.data)
      .toMatchObject({ year: 2027, entitled: 0, approvedDays: 0, available: 0 });
    expect((await calculate()).body.data).toMatchObject({ status: 'LEAVE', occurrences: [] });
    expect((await decision(approved.body.data, 'cancel')).body.data.status).toBe('CANCELLED');
    expect((await calculate()).body.data).toMatchObject({ status: 'ABSENT', occurrences: [
      expect.objectContaining({ type: 'ABSENCE_UNCLASSIFIED' }),
    ] });
    const newRequest = await submit();
    expect(newRequest.status).toBe(201);
    expect((await decision(newRequest.body.data, 'approve')).status).toBe(409);
    expect((await decision(newRequest.body.data, 'reject', 'Período incompatível')).body.data.status).toBe('REJECTED');
    expect((await submit()).status).toBe(201);
  });

  it('requires distinct approval and salary review and invalidates the review when the absence changes', async () => {
    const path = '/api/v1/attendance/absences';
    const fields = { reason: 'Ocorrência para conferência', startDate: '2026-11-04', endDate: '2026-11-04',
      unit: 'HOURS', duration: 8, qualification: 'JUSTIFIED' };
    const create = (body: Record<string, unknown>) => request(app).post(path)
      .set(...auth(actor)).set(...tenant(companyId)).send({ employeeId, ...body });
    const plan = () => withAbsenceTenant(companyId,
      transaction => readMonthlyAbsencePlan(companyId, employeeId, '2026-11-01', '2026-11-30', transaction));
    expect((await request(app).get(path).set(...auth(outsider)).set(...tenant(companyId))).status).toBe(403);
    expect((await create({ ...fields, attachmentIds: [randomUUID()] })).status).toBe(404);
    expect((await create({ ...fields, effect: 'LOSS' })).status).toBe(403);
    const pending = await create(fields);
    expect(pending.body).toMatchObject({ success: true, data: { status: 'PENDING', effect: 'UNCONFIRMED', version: 1 } });
    const id = pending.body.data.id;
    const decide = (expectedVersion: number) => request(app).post(`${path}/${id}/decisions`)
      .set(...auth(reviewer)).set(...tenant(companyId)).send({ status: 'APPROVED', expectedVersion });
    const conference = (input: Record<string, unknown>) => request(app).post(`${path}/${id}/conferences`)
      .set(...auth(reviewer)).set(...tenant(companyId)).send(input);
    const setEffect = (effect: string, expectedVersion: number) => request(app).patch(`${path}/${id}/effect`)
      .set(...auth(reviewer)).set(...tenant(companyId)).send({ effect, expectedVersion });
    const terms = { effect: 'LOSS', weeklyMinutes: 2640, dailyMinutes: 480,
      mealPolicy: 'FIXED', transportPolicy: 'FIXED', foundation: 'Duração e efeitos confirmados pelo RH' };
    expect((await conference({ ...terms, expectedVersion: 1 })).status).toBe(409);
    await expect(plan()).rejects.toThrow('aprovação e conferência');
    expect((await decide(1)).body.data.status).toBe('APPROVED');
    await expect(plan()).rejects.toThrow('aprovação e conferência');
    expect((await setEffect('LOSS', 2)).body.data).toMatchObject({ status: 'APPROVED', effect: 'LOSS', version: 3 });
    expect((await conference({ ...terms, foundation: 'Curto', expectedVersion: 3 })).status).toBe(400);
    expect((await conference({ ...terms, expectedVersion: 3 })).body.data.minutes).toBe(480);
    const first = await plan();
    expect(first).toMatchObject({ minutes: 480, signature: expect.stringMatching(/^[a-f0-9]{64}$/) });
    const edit = (body: Record<string, unknown>) => request(app).put(`${path}/${id}`)
      .set(...auth(actor)).set(...tenant(companyId)).send(body);
    expect((await edit({ ...fields, effect: 'NO_LOSS', expectedVersion: 3 })).status).toBe(403);
    const edited = await edit({ ...fields, reason: 'Registo corrigido', expectedVersion: 3 });
    expect(edited.body.data).toMatchObject({ status: 'PENDING', effect: 'LOSS', version: 4 });
    expect((await decide(4)).body.data.status).toBe('APPROVED');
    await expect(plan()).rejects.toThrow('aprovação e conferência');
    expect((await setEffect('NO_LOSS', 5)).body.data).toMatchObject({ effect: 'NO_LOSS', version: 6 });
    expect((await conference({ effect: 'NO_LOSS', foundation: terms.foundation, expectedVersion: 6 })).status).toBe(201);
    const second = await plan();
    expect(second.minutes).toBe(0);
    expect(second.signature).not.toBe(first.signature);
    const history = await request(app).get(`${path}/${id}`).set(...auth(actor)).set(...tenant(companyId));
    expect(history.body.data.conferences).toEqual([
      expect.objectContaining({ current: true, version: 2, effect: 'NO_LOSS' }),
      expect.objectContaining({ current: false, version: 1, absence: expect.objectContaining({ ...fields, duration: '8', effect: 'LOSS' }) }),
    ]);
    const changed = await setEffect('LOSS', 6);
    expect(changed.body.data).toMatchObject({ status: 'APPROVED', effect: 'LOSS', version: 7 });
    await expect(plan()).rejects.toThrow('aprovação e conferência');
  });

  it('runs the attendance schema migration up and down on SQLite', async () => {
    const queryInterface = sequelize.getQueryInterface();
    for (const table of ['attendance_outbox', 'attendance_entities', 'attendance_records']) {
      await queryInterface.dropTable(table);
    }
    const migration =
      require('../../infra/database/migrations/20261109000012-create-attendance.js') as {
        up(queryInterface: unknown, Sequelize: unknown): Promise<void>;
        down(queryInterface: unknown): Promise<void>;
      };
    await migration.up(queryInterface, require('sequelize'));
    expect(await queryInterface.describeTable('attendance_records')).toHaveProperty('occurredAt');
    await migration.down(queryInterface);
  });
});
