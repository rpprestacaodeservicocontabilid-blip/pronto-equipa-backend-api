'use strict';

const decisions = ['leave.requests.approve', 'leave.requests.reject', 'leave.requests.cancel'];
const roles = ['ADMIN', 'TENANT_HR'];

async function grants(queryInterface, Sequelize, transaction) {
  const quote = name => queryInterface.queryGenerator.quoteIdentifier(name);
  return queryInterface.sequelize.query(
    `SELECT r.id AS role_id, p.id AS permission_id
       FROM roles r JOIN permissions p ON p.scope = 'TENANT'
      WHERE r.${quote('companyId')} IS NULL AND r.${quote('isSystem')} = :system
        AND r.name IN (:roles)
        AND ((r.name = 'ADMIN' AND p.name LIKE 'leave.%') OR p.name IN (:decisions))`,
    { replacements: { system: true, roles, decisions }, type: Sequelize.QueryTypes.SELECT, transaction },
  );
}

module.exports = {
  async up(queryInterface, Sequelize) {
    await queryInterface.sequelize.transaction(async transaction => {
      const pairs = await grants(queryInterface, Sequelize, transaction);
      const quote = name => queryInterface.queryGenerator.quoteIdentifier(name);
      const existing = await queryInterface.sequelize.query(
        `SELECT ${quote('roleId')} AS role_id, ${quote('permissionId')} AS permission_id FROM role_permissions`,
        { type: Sequelize.QueryTypes.SELECT, transaction },
      );
      const keys = new Set(existing.map(row => `${row.role_id}:${row.permission_id}`));
      const missing = pairs.filter(row => !keys.has(`${row.role_id}:${row.permission_id}`));
      if (missing.length) await queryInterface.bulkInsert('role_permissions', missing.map(row => ({
        roleId: row.role_id, permissionId: row.permission_id, createdAt: new Date(),
      })), { transaction });
    });
  },
  async down(queryInterface, Sequelize) {
    await queryInterface.sequelize.transaction(async transaction => {
      const pairs = await grants(queryInterface, Sequelize, transaction);
      for (const row of pairs) {
        await queryInterface.bulkDelete('role_permissions', {
          roleId: row.role_id, permissionId: row.permission_id,
        }, { transaction });
      }
    });
  },
};
