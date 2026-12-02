'use strict';

const parameters = 'administrative_legal_parameters';
const revisions = 'disciplinary_case_revisions';
const permissions = ['legal-parameters:manage', 'legal-parameters:validate', 'ai-assistant:company:ask'];

async function grant(q, S) {
  const quote = name => q.queryGenerator.quoteIdentifier(name);
  await q.sequelize.transaction(async transaction => {
    const select = (statement, replacements) => q.sequelize.query(statement, {
      replacements, type: S.QueryTypes.SELECT, transaction,
    });
    const read = () => select('SELECT id, name FROM permissions WHERE name IN (:permissions)', { permissions });
    const known = new Set((await read()).map(row => row.name));
    const missing = permissions.filter(name => !known.has(name));
    const now = new Date();
    if (missing.length) await q.bulkInsert('permissions', missing.map(name => ({
      name, description: name, scope: 'TENANT', isSystem: true, resource: name.slice(0, name.lastIndexOf(':')),
      action: name.slice(name.lastIndexOf(':') + 1), createdAt: now, updatedAt: now,
    })), { transaction });
    const ids = await read();
    const roles = await select(`SELECT id, name FROM roles WHERE ${quote('companyId')} IS NULL
      AND ${quote('isSystem')} = TRUE AND name IN ('ADMIN','SUPER_ADMIN','TENANT_HR')`);
    for (const role of roles) {
      const rows = await select(`SELECT ${quote('permissionId')} AS permission_id FROM role_permissions
        WHERE ${quote('roleId')} = :roleId`, { roleId: role.id });
      const assigned = new Set(rows.map(row => row.permission_id));
      const eligible = ids.filter(row => !assigned.has(row.id) && (row.name !== permissions[1] || role.name !== 'TENANT_HR'));
      if (eligible.length) await q.bulkInsert('role_permissions',
        eligible.map(row => ({ roleId: role.id, permissionId: row.id, createdAt: now })), { transaction });
    }
  });
}

module.exports = {
  async up(q, S) {
    const dialect = q.sequelize.getDialect();
    const quote = name => q.queryGenerator.quoteIdentifier(name);
    const company = { type: S.INTEGER.UNSIGNED, allowNull: false, references: { model: 'companies', key: 'id' }, onDelete: 'RESTRICT' };
    const id = { type: S.UUID, allowNull: false };
    await q.createTable(parameters, {
      id: { ...id, primaryKey: true }, companyId: company, seriesId: id,
      revision: { type: S.INTEGER, allowNull: false }, version: { type: S.INTEGER, allowNull: false },
      state: { type: S.STRING(16), allowNull: false }, parameter: { type: S.JSON, allowNull: false },
      actorId: { type: S.INTEGER.UNSIGNED, allowNull: false }, reason: { type: S.STRING(1000), allowNull: true },
      createdAt: { type: S.DATE, allowNull: false },
    });
    await q.addIndex(parameters, ['companyId', 'seriesId', 'revision'], { unique: true, name: 'uq_admin_legal_series_revision' });
    await q.createTable(revisions, {
      companyId: { ...company, primaryKey: true }, caseId: { ...id, primaryKey: true },
      caseVersion: { type: S.INTEGER, allowNull: false, primaryKey: true },
      status: { type: S.STRING(32), allowNull: false }, actorId: { type: S.INTEGER.UNSIGNED, allowNull: true },
      snapshot: { type: S.JSON, allowNull: false }, createdAt: { type: S.DATE, allowNull: false },
    });
    if (dialect !== 'sqlite') await q.addConstraint(revisions, {
      name: 'fk_disciplinary_revision_case', fields: ['companyId', 'caseId'], type: 'foreign key',
      references: { table: 'disciplinary_cases', fields: ['companyId', 'id'] }, onDelete: 'RESTRICT',
    });
    const copy = `INSERT INTO ${revisions} (${['companyId', 'caseId', 'caseVersion', 'status', 'snapshot', 'createdAt'].map(quote).join(', ')})
      SELECT ${quote('companyId')}, id, version, status, ${quote('data')}, ${quote('updatedAt')} FROM disciplinary_cases`;
    if (dialect === 'postgres') {
      await q.sequelize.transaction(async transaction => {
        const companyIds = await q.sequelize.query('SELECT id FROM companies', { type: S.QueryTypes.SELECT, transaction });
        for (const { id } of companyIds) {
          await q.sequelize.query("SELECT set_config('app.current_tenant', :id, true)", { replacements: { id: String(id) }, transaction });
          await q.sequelize.query(`${copy} WHERE ${quote('companyId')} = :id`, { replacements: { id }, transaction });
        }
      });
      await q.sequelize.query(`CREATE FUNCTION reject_governance_history_change() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'Governance history is immutable'; END; $$`);
    } else await q.sequelize.query(copy);
    for (const table of [parameters, revisions]) {
      if (dialect === 'postgres') {
        const tenant = `${quote('companyId')} = NULLIF(current_setting('app.current_tenant', true), '')::integer`;
        await q.sequelize.query(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`);
        await q.sequelize.query(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`);
        await q.sequelize.query(`CREATE POLICY ${table}_tenant ON ${table} USING (${tenant}) WITH CHECK (${tenant})`);
        await q.sequelize.query(`CREATE TRIGGER ${table}_immutable BEFORE UPDATE OR DELETE ON ${table}
          FOR EACH ROW EXECUTE FUNCTION reject_governance_history_change()`);
      }
      if (dialect === 'mysql') for (const action of ['UPDATE', 'DELETE']) {
        await q.sequelize.query(`CREATE TRIGGER ${table}_${action.toLowerCase()} BEFORE ${action} ON ${table}
          FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='Governance history is immutable'`);
      }
    }
    await grant(q, S);
  },
  async down(q, S) {
    await q.sequelize.transaction(async transaction => {
      const rows = await q.sequelize.query('SELECT id FROM permissions WHERE name IN (:permissions)', {
        replacements: { permissions }, type: S.QueryTypes.SELECT, transaction,
      });
      if (rows.length) await q.bulkDelete('role_permissions', { permissionId: rows.map(row => row.id) }, { transaction });
      await q.bulkDelete('permissions', { name: permissions }, { transaction });
    });
    await q.dropTable(revisions);
    await q.dropTable(parameters);
    if (q.sequelize.getDialect() === 'postgres') await q.sequelize.query('DROP FUNCTION reject_governance_history_change()');
  },
};
