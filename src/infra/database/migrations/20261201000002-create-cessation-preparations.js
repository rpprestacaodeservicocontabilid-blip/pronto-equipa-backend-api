'use strict';

const table = 'cessation_preparations';
const permission = 'cessation:manage';

async function registerPermission(q, S) {
  const quote = name => q.queryGenerator.quoteIdentifier(name);
  await q.sequelize.transaction(async transaction => {
    const select = (sql, replacements) => q.sequelize.query(sql, { replacements, transaction, type: S.QueryTypes.SELECT });
    const find = () => select('SELECT id FROM permissions WHERE name = :permission', { permission });
    let [record] = await find();
    const now = new Date();
    if (!record) {
      await q.bulkInsert('permissions', [{ name: permission, description: 'Preparar direitos brutos de cessação',
        scope: 'TENANT', resource: 'cessation', action: 'manage', isSystem: true, createdAt: now, updatedAt: now }], { transaction });
      [record] = await find();
    }
    const roles = await select(`SELECT r.id FROM roles r WHERE r.name IN ('ADMIN', 'SUPER_ADMIN', 'TENANT_HR')
      AND r.${quote('companyId')} IS NULL AND r.${quote('isSystem')} = TRUE
      AND NOT EXISTS (SELECT 1 FROM role_permissions rp WHERE rp.${quote('roleId')} = r.id
      AND rp.${quote('permissionId')} = :permissionId)`, { permissionId: record.id });
    if (roles.length) await q.bulkInsert('role_permissions', roles.map(role => ({
      roleId: role.id, permissionId: record.id, createdAt: now,
    })), { transaction });
  });
}

module.exports = {
  async up(q, S) {
    const dialect = q.sequelize.getDialect();
    await q.createTable(table, {
      id: { type: S.UUID, primaryKey: true, allowNull: false },
      companyId: { type: S.INTEGER.UNSIGNED, allowNull: false, references: { model: 'companies', key: 'id' }, onDelete: 'RESTRICT' },
      employeeId: { type: S.UUID, allowNull: false },
      endDate: { type: S.DATEONLY, allowNull: false },
      revision: { type: S.INTEGER.UNSIGNED, allowNull: false },
      kind: { type: S.STRING(32), allowNull: false },
      calculationVersion: { type: S.INTEGER.UNSIGNED, allowNull: false },
      input: { type: S.JSON, allowNull: false },
      result: { type: S.JSON, allowNull: false },
      sources: { type: S.JSON, allowNull: false },
      fiscalMemory: { type: S.JSON, allowNull: true },
      createdBy: { type: S.INTEGER.UNSIGNED, allowNull: false },
      createdAt: { type: S.DATE, allowNull: false },
    });
    await q.addIndex(table, ['companyId', 'employeeId', 'endDate', 'revision'], {
      name: 'uq_cessation_preparation_revision', unique: true,
    });
    if (dialect !== 'sqlite') await q.addConstraint(table, {
      name: 'fk_cessation_preparation_employee', fields: ['companyId', 'employeeId'], type: 'foreign key',
      references: { table: 'employees', fields: ['companyId', 'id'] }, onDelete: 'RESTRICT',
    });
    const sql = statement => q.sequelize.query(statement);
    if (dialect === 'mysql') for (const action of ['UPDATE', 'DELETE'])
      await sql(`CREATE TRIGGER ${table}_${action.toLowerCase()} BEFORE ${action} ON ${table}
        FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='Cessation preparation revision is immutable'`);
    if (dialect === 'postgres') {
      await sql(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`);
      await sql(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`);
      const tenant = `"companyId" = NULLIF(current_setting('app.current_tenant', true), '')::integer`;
      await sql(`CREATE POLICY cessation_preparations_tenant ON ${table} USING (${tenant}) WITH CHECK (${tenant})`);
      await sql(`CREATE FUNCTION reject_cessation_preparation_change() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'Cessation preparation revision is immutable'; END; $$`);
      await sql(`CREATE TRIGGER cessation_preparations_immutable BEFORE UPDATE OR DELETE ON ${table}
        FOR EACH ROW EXECUTE FUNCTION reject_cessation_preparation_change()`);
    }
    await registerPermission(q, S);
  },
  async down(q, S) {
    await q.sequelize.transaction(async transaction => {
      const [row] = await q.sequelize.query('SELECT id FROM permissions WHERE name = :permission', {
        replacements: { permission }, type: S.QueryTypes.SELECT, transaction,
      });
      if (row) await q.bulkDelete('role_permissions', { permissionId: row.id }, { transaction });
      await q.bulkDelete('permissions', { name: permission }, { transaction });
    });
    await q.dropTable(table);
    if (q.sequelize.getDialect() === 'postgres')
      await q.sequelize.query('DROP FUNCTION IF EXISTS reject_cessation_preparation_change()');
  },
};
