'use strict';

module.exports = {
  async up(q, S) {
    const id = () => ({ type: S.INTEGER.UNSIGNED, allowNull: false });
    const ref = (model, onDelete) => ({ ...id(), references: { model, key: 'id' }, onDelete });
    const timestamp = { type: S.DATE, allowNull: false };
    await q.createTable('company_invitations', {
      id: { type: S.UUID, primaryKey: true, allowNull: false },
      companyId: ref('companies', 'CASCADE'),
      roleId: ref('roles', 'RESTRICT'),
      invitedBy: ref('users', 'RESTRICT'),
      email: { type: S.STRING(254), allowNull: false },
      pendingEmail: { type: S.STRING(254), allowNull: true },
      status: { type: S.STRING(16), allowNull: false },
      expiresAt: timestamp,
      resolvedAt: { type: S.DATE, allowNull: true },
      createdAt: timestamp,
      updatedAt: timestamp,
    });
    await q.addIndex('company_invitations', ['companyId', 'pendingEmail'], {
      unique: true, name: 'uq_company_invitation_pending_email',
    });
    await q.addIndex('company_invitations', ['email', 'status', 'expiresAt'], {
      name: 'ix_company_invitation_recipient',
    });
    await q.createTable('user_active_companies', {
      userId: { ...ref('users', 'CASCADE'), primaryKey: true },
      companyId: ref('companies', 'CASCADE'),
    });
  },
  async down(q) {
    await q.dropTable('user_active_companies');
    await q.dropTable('company_invitations');
  },
};
