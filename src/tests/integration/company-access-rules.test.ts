import request from 'supertest';
import { DataTypes, QueryTypes } from 'sequelize';
import { sequelize } from '../../infra/database';
import { app } from '../../main/app';
import { SequelizePasswordResetTokenRepository } from '../../modules/auth/infrastructure/persistence/repository/sequelize-password-reset.repository';
import { UserModel } from '../../modules/user/infrastructure/persistence/models/user.model';
import { createActor, TestActor } from '../support/auth';
import { resetTestDatabase } from '../support/database';

jest.setTimeout(60_000);

const prefix = '/api/v1';
const auth = (actor: TestActor): [string, string] => ['Authorization', actor.authorization];
const company = (id: number): [string, string] => ['X-Company-Id', String(id)];
const inviteeEmail = 'recipient@prontoequipas.test';

describe('Company access rules', () => {
  let admin: TestActor;
  let outsider: TestActor;
  let invitee: TestActor;
  let companyId: number;
  let otherCompanyId: number;
  let viewerRole: number;

  beforeAll(async () => {
    await resetTestDatabase();
    const migration = require('../../infra/database/migrations/20261130000001-create-company-access-preferences.js');
    await migration.up(sequelize.getQueryInterface(), DataTypes);
    const rolesSeed = require('../../infra/database/migrations/20261130000002-seed-company-access-profiles.js');
    await rolesSeed.up(sequelize.getQueryInterface(), { QueryTypes });
    admin = await createActor();
    outsider = await createActor();
    invitee = await createActor({ email: inviteeEmail });
    const create = (actor: TestActor, name: string, isDemo = false) =>
      request(app).post(prefix + '/companies').set(...auth(actor)).send({ name, isDemo });
    companyId = (await create(admin, 'Company access Alpha').expect(201)).body.data.id;
    otherCompanyId = (await create(outsider, 'Company access Beta', true).expect(201)).body.data.id;
    const roles = await request(app).get(prefix + '/company/roles').set(...auth(admin)).set(...company(companyId)).expect(200);
    viewerRole = roles.body.data.find((role: { name: string }) => role.name === 'TENANT_VIEWER').id;
  });

  it('requires authentication and scopes the active preference to the user and their memberships', async () => {
    await request(app).get(prefix + '/companies/active').expect(401);
    await request(app).put(prefix + '/companies/active').set(...auth(admin)).send({ companyId }).expect(200);
    await request(app).put(prefix + '/companies/active').set(...auth(admin)).send({ companyId: otherCompanyId }).expect(403);
    const active = await request(app).get(prefix + '/companies/active').set(...auth(admin)).expect(200);
    const other = await request(app).get(prefix + '/companies/active').set(...auth(outsider)).expect(200);
    expect(active.body.data.companyId).toBe(companyId);
    expect(other.body.data.companyId).toBeNull();
    const list = await request(app).get(prefix + '/companies').set(...auth(outsider)).expect(200);
    expect(list.body.data).toEqual([expect.objectContaining({ id: otherCompanyId, isDemo: true })]);
    await request(app).get(prefix + '/company/context').set(...auth(outsider)).set(...company(companyId)).expect(403);
    const operator = await createActor({ roles: ['SUPER_ADMIN'] });
    const indicators = await request(app).get(prefix + '/platform/companies/summary').set(...auth(operator)).expect(200);
    expect(indicators.body.data.total).toBe(1);
  });

  it('checks company scope, email confirmation and duplicate pending invitations', async () => {
    const send = (email: string) => request(app).post(prefix + '/company/invitations')
      .set(...auth(admin)).set(...company(companyId)).send({ email, roleId: viewerRole });
    const pending = await send(inviteeEmail.toUpperCase()).expect(201);
    await send(inviteeEmail).expect(409);
    const id: string = pending.body.data.id;
    const accept = (actor: TestActor) => request(app).post(prefix + '/companies/invitations/' + id + '/accept').set(...auth(actor));
    await accept(outsider).expect(404);
    await UserModel.update({ emailVerifiedAt: null }, { where: { id: invitee.userId } });
    await accept(invitee).expect(403);
    await UserModel.update({ emailVerifiedAt: new Date() }, { where: { id: invitee.userId } });
    const inbox = await request(app).get(prefix + '/companies/invitations').set(...auth(invitee)).expect(200);
    expect(inbox.body.data[0]).toEqual(expect.objectContaining({
      id, companyName: 'Company access Alpha', roleName: 'TENANT_VIEWER', email: inviteeEmail,
    }));
    await accept(invitee).expect(200);
    const context = await request(app).get(prefix + '/company/context').set(...auth(invitee)).set(...company(companyId)).expect(200);
    expect(context.body.data.membership.roleName).toBe('TENANT_VIEWER');
    await request(app).patch(prefix + '/company').set(...auth(invitee)).set(...company(companyId)).send({ name: 'blocked' }).expect(403);
    const duplicate = await send(inviteeEmail).expect(201);
    await request(app).post(prefix + '/companies/invitations/' + duplicate.body.data.id + '/accept').set(...auth(invitee)).expect(409);
  });

  it('protects the last active administrator from demotion or removal', async () => {
    const members = await request(app).get(prefix + '/company/membros').set(...auth(admin)).set(...company(companyId)).expect(200);
    const id = members.body.data.find((member: { userId: number }) => member.userId === admin.userId).id;
    await request(app).patch(prefix + '/company/membros/' + id).set(...auth(admin)).set(...company(companyId))
      .send({ roleId: viewerRole }).expect(400);
    await request(app).delete(prefix + '/company/membros/' + id).set(...auth(admin)).set(...company(companyId)).expect(400);
  });

  it('keeps company membership and role during password recovery', async () => {
    const email = 'reset-with-membership@prontoequipas.test';
    const recipient = await createActor({ email });
    const invitation = await request(app).post(prefix + '/company/invitations')
      .set(...auth(admin)).set(...company(companyId)).send({ email, roleId: viewerRole }).expect(201);
    await request(app).post(prefix + '/companies/invitations/' + invitation.body.data.id + '/accept')
      .set(...auth(recipient)).expect(200);
    const recovery = await new SequelizePasswordResetTokenRepository().create({ authAccountId: recipient.accountId });
    const newPassword = 'Recovery-Test-Only-456!';
    await request(app).post(prefix + '/auth/reset-password')
      .send({ token: recovery.value, newPassword, confirmPassword: newPassword }).expect(200);
    const members = await request(app).get(prefix + '/company/membros').set(...auth(admin)).set(...company(companyId)).expect(200);
    expect(members.body.data).toContainEqual(expect.objectContaining({
      userId: recipient.userId, roleId: viewerRole, status: 'ACTIVE',
    }));
  });

  it('enforces expiration and allows only valid invitation state changes', async () => {
    const email = 'invite-flow@prontoequipas.test';
    const recipient = await createActor({ email });
    const send = () => request(app).post(prefix + '/company/invitations')
      .set(...auth(admin)).set(...company(companyId)).send({ email, roleId: viewerRole }).expect(201);
    const decide = (id: string, action: string) => request(app).post(prefix + '/companies/invitations/' + id + '/' + action)
      .set(...auth(recipient));
    const expired = (await send()).body.data.id;
    const stored = await sequelize.models.CompanyInvitation.findByPk(expired);
    expect(stored).not.toBeNull();
    await stored!.update({ expiresAt: new Date(Date.now() - 60_000) });
    await decide(expired, 'accept').expect(409);
    const declined = (await send()).body.data.id;
    await decide(declined, 'decline').expect(200);
    await decide(declined, 'accept').expect(409);
    const revoked = (await send()).body.data.id;
    await request(app).post(prefix + '/company/invitations/' + revoked + '/revoke')
      .set(...auth(admin)).set(...company(companyId)).expect(200);
    await decide(revoked, 'accept').expect(409);
  });

  it('validates the company name and accepts incomplete optional identification', async () => {
    const update = (name: string) => request(app).patch(prefix + '/company').set(...auth(admin))
      .set(...company(companyId)).send({ name, profile: { tradeName: null } });
    await update('x').expect(400);
    await update('x'.repeat(201)).expect(400);
    await update('a'.repeat(200)).expect(200);
  });
});
