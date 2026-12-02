'use strict';

const table = 'rent_preparations';
const permission = 'rent:manage';

async function permissions(q, S, add) {
  const quote = name => q.queryGenerator.quoteIdentifier(name);
  await q.sequelize.transaction(async transaction => {
    const select = (statement, replacements) => q.sequelize.query(statement, {
      replacements, type: S.QueryTypes.SELECT, transaction,
    });
    const read = () => select('SELECT id FROM permissions WHERE name = :permission', { permission });
    let [row] = await read();
    if (!add) {
      if (row) await q.bulkDelete('role_permissions', { permissionId: row.id }, { transaction });
      await q.bulkDelete('permissions', { name: permission }, { transaction });
      return;
    }
    const now = new Date();
    if (!row) {
      await q.bulkInsert('permissions', [{ name: permission, description: 'Preparar o RENT anual',
        resource: 'rent', action: 'manage', scope: 'TENANT', isSystem: true, createdAt: now, updatedAt: now }], { transaction });
      [row] = await read();
    }
    const roles = await select(`SELECT r.id FROM roles r WHERE r.name IN ('ADMIN', 'SUPER_ADMIN', 'TENANT_HR')
      AND r.${quote('companyId')} IS NULL AND r.${quote('isSystem')} = TRUE
      AND NOT EXISTS (SELECT 1 FROM role_permissions rp WHERE rp.${quote('roleId')} = r.id
      AND rp.${quote('permissionId')} = :permissionId)`, { permissionId: row.id });
    if (roles.length) await q.bulkInsert('role_permissions', roles.map(role => ({
      roleId: role.id, permissionId: row.id, createdAt: now,
    })), { transaction });
  });
}

module.exports = {
  async up(q, S) {
    await q.createTable(table, {
      companyId: { type: S.INTEGER.UNSIGNED, primaryKey: true, allowNull: false,
        references: { model: 'companies', key: 'id' }, onDelete: 'RESTRICT' },
      year: { type: S.INTEGER, primaryKey: true, allowNull: false },
      revision: { type: S.INTEGER, allowNull: false },
      data: { type: S.JSON, allowNull: false },
      updatedBy: { type: S.INTEGER.UNSIGNED, allowNull: false },
      createdAt: { type: S.DATE, allowNull: false },
      updatedAt: { type: S.DATE, allowNull: false },
    });
    if (q.sequelize.getDialect() === 'postgres') {
      const tenant = `"companyId" = NULLIF(current_setting('app.current_tenant', true), '')::integer`;
      await q.sequelize.query(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`);
      await q.sequelize.query(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`);
      await q.sequelize.query(`CREATE POLICY rent_preparations_tenant ON ${table} USING (${tenant}) WITH CHECK (${tenant})`);
    }
    await permissions(q, S, true);
  },
  async down(q, S) {
    await permissions(q, S, false);
    await q.dropTable(table);
  },
};
