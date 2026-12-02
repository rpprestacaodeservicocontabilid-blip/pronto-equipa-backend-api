'use strict';

// Each role is assigned through company_members and only receives tenant permissions.
const read = [
  'company.read', 'employees.read', 'employees.history.read', 'contracts.read',
  'contracts.history.read', 'organization:read', 'leave.accounts.read', 'leave.requests.read',
  'leave.planning.read', 'attendance.days.read', 'attendance.periods.read',
];
const preparation = [
  'employees.create', 'employees.update', 'employees.transfer',
  'contracts.create', 'contracts.update', 'contracts.submit', 'contracts.renew', 'contracts.amend',
  'leave.requests.create', 'leave.requests.update', 'leave.requests.submit',
  'payroll:read', 'payroll:periods:create', 'payroll:periods:update', 'payroll:periods:open',
  'payroll:runs:create', 'payroll:runs:validate', 'payroll:runs:process', 'payroll:runs:retry',
  'payroll:results:read', 'payroll:approvals:submit',
];
const profiles = [
  ['TENANT_HR', 'Técnico de RH', [...read, ...preparation]],
  ['TENANT_VIEWER', 'Consulta', read],
];

module.exports = {
  async up(q, S) {
    const quote = (column) => q.queryGenerator.quoteIdentifier(column);
    await q.sequelize.transaction(async (transaction) => {
      const select = (sql, replacements) =>
        q.sequelize.query(sql, { replacements, transaction, type: S.QueryTypes.SELECT });
      const now = new Date();
      for (const [name, description, permissions] of profiles) {
        const find = () => select(
          `SELECT id, ${quote('isSystem')} FROM roles WHERE name = :name AND ${quote('companyId')} IS NULL`,
          { name },
        );
        let roles = await find();
        if (!roles.length) {
          await q.bulkInsert('roles', [{
            name, description, companyId: null, isSystem: true, createdAt: now, updatedAt: now,
          }], { transaction });
          roles = await find();
        }
        if (roles.length !== 1 || !roles[0].isSystem) throw new Error(`Perfil de sistema em conflito: ${name}`);
        const roleId = roles[0].id;
        const allowed = await select(
          'SELECT id FROM permissions WHERE scope = :scope AND name IN (:permissions)',
          { scope: 'TENANT', permissions },
        );
        const assigned = await select(
          `SELECT ${quote('permissionId')} FROM role_permissions WHERE ${quote('roleId')} = :roleId`,
          { roleId },
        );
        const existing = new Set(assigned.map((row) => row.permissionId));
        const missing = allowed.filter(({ id }) => !existing.has(id));
        if (missing.length) await q.bulkInsert('role_permissions', missing.map(({ id }) => ({
          roleId, permissionId: id, createdAt: now,
        })), { transaction });
      }
    });
  },
  async down(q, S) {
    const quote = (column) => q.queryGenerator.quoteIdentifier(column);
    await q.sequelize.transaction(async (transaction) => {
      const roles = await q.sequelize.query(
        `SELECT id FROM roles WHERE ${quote('companyId')} IS NULL AND ${quote('isSystem')} = :system AND name IN (:names)`,
        { replacements: { system: true, names: profiles.map(([name]) => name) }, transaction, type: S.QueryTypes.SELECT },
      );
      const ids = roles.map(({ id }) => id);
      if (!ids.length) return;
      await q.bulkDelete('role_permissions', { roleId: ids }, { transaction });
      await q.bulkDelete('roles', { id: ids }, { transaction });
    });
  },
};
