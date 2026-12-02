'use strict';

const { QueryTypes } = require('sequelize');
const permissions = {
  read: 'Consultar faltas, conferências e alertas.',
  manage: 'Registar e alterar faltas.',
  decide: 'Decidir pedidos de falta.',
  confer: 'Conferir o efeito salarial de faltas aprovadas.',
};
const names = Object.keys(permissions).map(action => `attendance.absences.${action}`);

module.exports = {
  async up(q) {
    const quote = value => q.queryGenerator.quoteIdentifier(value);
    await q.sequelize.transaction(async transaction => {
      const select = (sql, replacements) => q.sequelize.query(sql, { type: QueryTypes.SELECT, replacements, transaction });
      const find = () => select('SELECT id, name FROM permissions WHERE name IN (:names)', { names });
      const existing = new Set((await find()).map(permission => permission.name));
      const now = new Date();
      const missing = Object.entries(permissions)
        .filter(([action]) => !existing.has(`attendance.absences.${action}`))
        .map(([action, description]) => ({ name: `attendance.absences.${action}`, description, action,
          resource: 'attendance.absences', scope: 'TENANT', isSystem: true, createdAt: now, updatedAt: now }));
      if (missing.length) await q.bulkInsert('permissions', missing, { transaction });
      const roles = await select(
        `SELECT id FROM roles WHERE name IN ('ADMIN', 'TENANT_HR')
         AND ${quote('companyId')} IS NULL AND ${quote('isSystem')} = :system`, { system: true },
      );
      const ids = (await find()).map(permission => permission.id);
      if (!roles.length) return;
      const assigned = await select(
        `SELECT ${quote('roleId')} AS role_id, ${quote('permissionId')} AS permission_id
          FROM role_permissions WHERE ${quote('permissionId')} IN (:ids)`, { ids },
      );
      const keys = new Set(assigned.map(value => `${value.role_id}:${value.permission_id}`));
      const rows = roles.flatMap(role => ids.filter(id => !keys.has(`${role.id}:${id}`))
        .map(permissionId => ({ roleId: role.id, permissionId, createdAt: now })));
      if (rows.length) await q.bulkInsert('role_permissions', rows, { transaction });
    });
  },
  async down(q) {
    await q.sequelize.transaction(async transaction => {
      const permissions = await q.sequelize.query('SELECT id FROM permissions WHERE name IN (:names)', {
        replacements: { names }, type: QueryTypes.SELECT, transaction,
      });
      await q.bulkDelete('role_permissions', { permissionId: permissions.map(permission => permission.id) }, { transaction });
      await q.bulkDelete('permissions', { name: names }, { transaction });
    });
  },
};
