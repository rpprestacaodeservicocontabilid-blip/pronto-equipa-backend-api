'use strict';

const operational = [
  'reports:catalog:read', 'reports:execute', 'reports:executions:read', 'reports:exports:create',
  'reports:exports:download', 'reports:dashboard:read', 'reports:kpis:read', 'reports:hr:read',
  'reports:attendance:read', 'reports:leave:read', 'reports:contracts:read',
];
const financial = ['reports:payroll:read', 'reports:salary:read-sensitive'];

module.exports = {
  async up(q, S) {
    const quote = name => q.queryGenerator.quoteIdentifier(name);
    await q.sequelize.transaction(async transaction => {
      const pairs = await q.sequelize.query(
        `SELECT r.id AS role_id, p.id AS permission_id
           FROM roles r JOIN permissions p ON p.scope = 'TENANT' AND p.${quote('isSystem')} = TRUE
          WHERE r.${quote('companyId')} IS NULL AND r.${quote('isSystem')} = TRUE
            AND r.name IN ('ADMIN', 'SUPER_ADMIN', 'TENANT_HR')
            AND (p.name IN (:operational) OR (r.name <> 'TENANT_HR' AND p.name IN (:financial)))
            AND NOT EXISTS (SELECT 1 FROM role_permissions rp
              WHERE rp.${quote('roleId')} = r.id AND rp.${quote('permissionId')} = p.id)`,
        { replacements: { operational, financial }, type: S.QueryTypes.SELECT, transaction },
      );
      const now = new Date();
      if (pairs.length) await q.bulkInsert('role_permissions', pairs.map(pair => ({
        roleId: pair.role_id, permissionId: pair.permission_id, createdAt: now,
      })), { transaction });
    });
  },
  // These permissions are shared with the existing catalog and manual grants.
  async down() {},
};
