import { DataTypes, Model, Op, Transaction, UniqueConstraintError } from 'sequelize';
import { randomUUID } from 'node:crypto';
import { sequelize } from '../../../../../infra/database';
import { ConflictError, ForbiddenError, NotFoundError } from '../../../../../shared/errors/app.error';
import { AuditRecorderPort } from '../../../../audit/application/ports/audit-recorder.port';
import { RoleModel } from '../../../../user/infrastructure/persistence/models/role.model';
import { UserModel } from '../../../../user/infrastructure/persistence/models/user.model';
import {
  CompanyAccessPreferences,
  CompanyInvitation,
  InvitationDecision,
} from '../../../application/ports/company-access-preferences.port';
import { CompanyMemberModel } from '../models/company-member.model';
import { CompanyModel } from '../models/company.model';

type InvitationRow = CompanyInvitation & { pendingEmail: string | null; updatedAt: Date };
type ActiveCompany = { userId: number; companyId: number };
const Invitation = sequelize.define<Model<InvitationRow>>('CompanyInvitation', {
  id: { type: DataTypes.UUID, primaryKey: true },
  companyId: DataTypes.INTEGER.UNSIGNED,
  roleId: DataTypes.INTEGER.UNSIGNED,
  invitedBy: DataTypes.INTEGER.UNSIGNED,
  email: DataTypes.STRING(254),
  pendingEmail: DataTypes.STRING(254),
  status: DataTypes.STRING(16),
  expiresAt: DataTypes.DATE,
  resolvedAt: DataTypes.DATE,
  createdAt: DataTypes.DATE,
  updatedAt: DataTypes.DATE,
}, { tableName: 'company_invitations' });
const Preference = sequelize.define<Model<ActiveCompany>>('UserActiveCompany', {
  userId: { type: DataTypes.INTEGER.UNSIGNED, primaryKey: true },
  companyId: DataTypes.INTEGER.UNSIGNED,
}, { tableName: 'user_active_companies', timestamps: false });

const INVITATION_DURATION_MS = 7 * 24 * 60 * 60 * 1000;
const read = (row: Model<InvitationRow>, now: Date): CompanyInvitation => {
  const { pendingEmail: _pendingEmail, updatedAt: _updatedAt, ...invitation } = row.get({ plain: true });
  const expiresAt = new Date(invitation.expiresAt).getTime();
  if (invitation.status === 'PENDING' && (!Number.isFinite(expiresAt) || expiresAt <= now.getTime())) {
    invitation.status = 'EXPIRED';
  }
  return invitation;
};

export class SequelizeCompanyAccessPreferences implements CompanyAccessPreferences {
  constructor(private readonly audit: AuditRecorderPort) {}

  async invite(companyId: number, actorId: number, address: string, roleId: number) {
    const email = address.trim().toLowerCase();
    try {
      const result = await sequelize.transaction(async (transaction) => {
        await this.lockActiveCompany(companyId, transaction);
        await this.requireAssignableRole(companyId, roleId, transaction);
        const now = new Date();
        await Invitation.update({ status: 'EXPIRED', pendingEmail: null, resolvedAt: now }, {
          where: { companyId, pendingEmail: email, expiresAt: { [Op.lte]: now } },
          transaction,
        });
        const row = await Invitation.create({
          id: randomUUID(), companyId, roleId, invitedBy: actorId, email,
          pendingEmail: email, status: 'PENDING', resolvedAt: null,
          expiresAt: new Date(now.getTime() + INVITATION_DURATION_MS), createdAt: now, updatedAt: now,
        }, { transaction });
        return read(row, now);
      });
      await this.record(result, actorId);
      return result;
    } catch (error) {
      if (error instanceof UniqueConstraintError)
        throw new ConflictError('Já existe um convite pendente para este e-mail nesta empresa.');
      throw error;
    }
  }

  async listInvitations(companyId: number, limit: number, offset: number) {
    const rows = await Invitation.findAll({
      where: { companyId }, order: [['createdAt', 'DESC'], ['id', 'DESC']], limit, offset,
    });
    const now = new Date();
    return rows.map((row) => read(row, now));
  }

  async inbox(userId: number, limit: number, offset: number) {
    const email = await this.verifiedEmail(userId);
    const now = new Date();
    const rows = await Invitation.findAll({
      where: { email, status: 'PENDING', expiresAt: { [Op.gt]: now } },
      order: [['createdAt', 'DESC'], ['id', 'DESC']], limit, offset,
    });
    const invitations = rows.map((row) => read(row, now));
    if (!invitations.length) return invitations;
    const [companies, roles] = await Promise.all([
      CompanyModel.findAll({ where: { id: invitations.map(item => item.companyId) }, attributes: ['id', 'name'] }),
      RoleModel.findAll({ where: { id: invitations.map(item => item.roleId) }, attributes: ['id', 'name', 'companyId'] }),
    ]);
    const companyNames = new Map(companies.map(company => [company.id, company.name]));
    const rolesById = new Map(roles.map(role => [role.id, role]));
    return invitations.map(invitation => {
      const role = rolesById.get(invitation.roleId);
      return {
        ...invitation,
        companyName: companyNames.get(invitation.companyId),
        roleName: role && (role.companyId === null || role.companyId === invitation.companyId) ? role.name : undefined,
      };
    });
  }

  async decide(id: string, userId: number, decision: InvitationDecision) {
    const email = await this.verifiedEmail(userId);
    const invitation = await Invitation.findOne({ where: { id, email } });
    if (!invitation) throw new NotFoundError('Convite');
    const companyId = invitation.getDataValue('companyId');
    try {
      const result = await sequelize.transaction(async (transaction) => {
        if (decision === 'ACCEPTED') await this.lockActiveCompany(companyId, transaction);
        const verified = await this.verifiedEmail(userId, transaction);
        const found = await Invitation.findOne({
          where: { id, email: verified }, transaction, lock: transaction.LOCK.UPDATE,
        });
        const now = new Date();
        const row = this.requirePending(found, now);
        const pending = read(row, now);
        if (decision === 'ACCEPTED') {
          await this.requireAssignableRole(companyId, pending.roleId, transaction);
          if (await CompanyMemberModel.findOne({ where: { companyId, userId }, transaction }))
            throw new ConflictError('Já existe um vínculo. O perfil deve ser gerido em Membros.');
          await CompanyMemberModel.create({
            companyId, userId, roleId: pending.roleId, invitedBy: pending.invitedBy,
            status: 'ACTIVE', joinedAt: now, createdAt: now, updatedAt: now,
          }, { transaction });
        }
        await row.update({ status: decision, pendingEmail: null, resolvedAt: now }, { transaction });
        return read(row, now);
      });
      await this.record(result, userId);
      return result;
    } catch (error) {
      if (error instanceof UniqueConstraintError)
        throw new ConflictError('Já existe um vínculo. O perfil deve ser gerido em Membros.');
      throw error;
    }
  }

  async revoke(companyId: number, id: string, actorId: number) {
    const result = await sequelize.transaction(async (transaction) => {
      const found = await Invitation.findOne({
        where: { id, companyId }, transaction, lock: transaction.LOCK.UPDATE,
      });
      const now = new Date();
      const row = this.requirePending(found, now);
      await row.update({ status: 'REVOKED', pendingEmail: null, resolvedAt: now }, { transaction });
      return read(row, now);
    });
    await this.record(result, actorId);
    return result;
  }

  async getActiveCompany(userId: number) {
    const selected = await Preference.findByPk(userId);
    if (!selected) return null;
    const companyId = selected.getDataValue('companyId');
    return await this.hasActiveMembership(userId, companyId) ? companyId : null;
  }

  async setActiveCompany(userId: number, companyId: number) {
    await sequelize.transaction(async (transaction) => {
      if (!(await this.findActiveCompany(companyId, transaction)) ||
          !(await this.hasActiveMembership(userId, companyId, transaction)))
        throw new ForbiddenError('É necessário um vínculo activo com esta empresa.');
      await Preference.upsert({ userId, companyId }, { transaction });
    });
    return companyId;
  }

  private async hasActiveMembership(userId: number, companyId: number, transaction?: Transaction) {
    const company = await CompanyModel.findOne({ where: { id: companyId, status: 'ACTIVE' }, transaction });
    return Boolean(company && await CompanyMemberModel.findOne({
      where: { companyId, userId, status: 'ACTIVE' }, transaction,
    }));
  }

  private async verifiedEmail(userId: number, transaction?: Transaction) {
    const user = await UserModel.findOne({
      where: { id: userId, status: 'ACTIVE', emailVerifiedAt: { [Op.ne]: null } },
      attributes: ['email'], transaction, ...(transaction && { lock: transaction.LOCK.UPDATE }),
    });
    if (!user) throw new ForbiddenError('É necessária uma conta activa com e-mail confirmado.');
    return user.email.trim().toLowerCase();
  }

  private async lockActiveCompany(companyId: number, transaction: Transaction) {
    if (!(await this.findActiveCompany(companyId, transaction))) throw new NotFoundError('Empresa activa');
  }

  private findActiveCompany(companyId: number, transaction: Transaction) {
    return CompanyModel.findOne({
      where: { id: companyId, status: 'ACTIVE' }, transaction, lock: transaction.LOCK.UPDATE,
    });
  }

  private async requireAssignableRole(companyId: number, id: number, transaction: Transaction) {
    if (!(await RoleModel.findOne({
      where: {
        id,
        [Op.or]: [
          { companyId },
          { companyId: null, isSystem: true, name: { [Op.in]: ['ADMIN', 'TENANT_HR', 'TENANT_VIEWER'] } },
        ],
      },
      transaction, lock: transaction.LOCK.UPDATE,
    }))) throw new NotFoundError('Perfil da empresa');
  }

  private requirePending(row: Model<InvitationRow> | null, now: Date) {
    if (!row) throw new NotFoundError('Convite');
    const invitation = read(row, now);
    if (invitation.status !== 'PENDING') throw new ConflictError('O convite não está pendente ou expirou.');
    return row;
  }

  private async record(invitation: CompanyInvitation, actorId: number) {
    await this.audit.record({
      companyId: invitation.companyId, actorUserId: actorId,
      action: `company.invitation.${invitation.status.toLowerCase()}`,
      entityType: 'company_invitation', entityId: invitation.id,
      after: { roleId: invitation.roleId, status: invitation.status },
    });
  }
}
