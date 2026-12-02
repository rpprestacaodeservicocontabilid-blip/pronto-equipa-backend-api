'use strict';

const cases = 'disciplinary_cases';
const documents = 'disciplinary_documents';
const permissions = ['disciplinary:read', 'disciplinary:manage', 'disciplinary:decide'];

async function registerPermissions(q, S) {
  const quote = name => q.queryGenerator.quoteIdentifier(name);
  await q.sequelize.transaction(async transaction => {
    const select = (sql, replacements) => q.sequelize.query(sql, { type: S.QueryTypes.SELECT, transaction, replacements });
    const now = new Date();
    const read = () => select('SELECT id, name FROM permissions WHERE name IN (:names)', { names: permissions });
    const already = new Set((await read()).map(row => row.name));
    const missing = permissions.filter(name => !already.has(name));
    if (missing.length) await q.bulkInsert('permissions', missing.map(name => ({
      name, description: name, scope: 'TENANT', resource: 'disciplinary', action: name.split(':')[1],
      isSystem: true, createdAt: now, updatedAt: now,
    })), { transaction });
    const all = await read();
    const roles = await select(`SELECT id, name FROM roles WHERE name IN ('ADMIN', 'SUPER_ADMIN', 'TENANT_HR')
      AND ${quote('companyId')} IS NULL AND ${quote('isSystem')} = TRUE`);
    for (const role of roles) {
      const current = await select(`SELECT ${quote('permissionId')} AS permission_id FROM role_permissions
        WHERE ${quote('roleId')} = :id`, { id: role.id });
      const assigned = new Set(current.map(row => row.permission_id));
      const additions = all.filter(row => !assigned.has(row.id) && (role.name !== 'TENANT_HR' || row.name !== 'disciplinary:decide'));
      if (additions.length) await q.bulkInsert('role_permissions',
        additions.map(row => ({ roleId: role.id, permissionId: row.id, createdAt: now })), { transaction });
    }
  });
}

module.exports = {
  async up(q, S) {
    const dialect = q.sequelize.getDialect();
    const id = { type: S.UUID, allowNull: false };
    const base = {
      id: { ...id, primaryKey: true },
      companyId: { type: S.INTEGER.UNSIGNED, allowNull: false, references: { model: 'companies', key: 'id' } },
      createdAt: { type: S.DATE, allowNull: false },
    };
    await q.createTable(cases, {
      ...base, employeeId: id, reference: { type: S.STRING(50), allowNull: false },
      status: { type: S.STRING(32), allowNull: false }, version: { type: S.INTEGER, allowNull: false },
      data: { type: S.JSON, allowNull: false }, updatedAt: { type: S.DATE, allowNull: false },
    });
    await q.createTable(documents, {
      ...base, caseId: id, caseVersion: { type: S.INTEGER, allowNull: false },
      kind: { type: S.STRING(16), allowNull: false }, createdBy: { type: S.INTEGER, allowNull: false },
      snapshot: { type: S.JSON, allowNull: false },
    });
    await q.addIndex(cases, ['companyId', 'id'], { unique: true, name: 'uq_disciplinary_case_tenant_id' });
    await q.addIndex(cases, ['companyId', 'reference'], { unique: true, name: 'uq_disciplinary_case_reference' });
    await q.addIndex(cases, ['companyId', 'employeeId', 'createdAt'], { name: 'ix_disciplinary_case_employee' });
    await q.addIndex(documents, ['companyId', 'caseId', 'caseVersion', 'kind'], { unique: true, name: 'uq_disciplinary_doc_version' });
    if (dialect !== 'sqlite') for (const [table, column, target] of [
      [cases, 'employeeId', 'employees'], [documents, 'caseId', cases],
    ]) await q.addConstraint(table, { fields: ['companyId', column], type: 'foreign key',
      name: `fk_${table}_owner`, references: { table: target, fields: ['companyId', 'id'] }, onDelete: 'RESTRICT' });

    const sql = statement => q.sequelize.query(statement);
    if (dialect === 'mysql') for (const action of ['UPDATE', 'DELETE'])
      await sql(`CREATE TRIGGER ${documents}_${action.toLowerCase()} BEFORE ${action} ON ${documents}
        FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='Disciplinary document snapshot is immutable'`);
    if (dialect === 'postgres') {
      for (const table of [cases, documents]) {
        await sql(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`);
        await sql(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`);
        const tenant = `"companyId" = NULLIF(current_setting('app.current_tenant', true), '')::integer`;
        await sql(`CREATE POLICY ${table}_tenant ON ${table} USING (${tenant}) WITH CHECK (${tenant})`);
      }
      await sql(`CREATE FUNCTION reject_disciplinary_document_change() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'Disciplinary document snapshot is immutable'; END; $$`);
      await sql(`CREATE TRIGGER disciplinary_document_immutable BEFORE UPDATE OR DELETE ON ${documents}
        FOR EACH ROW EXECUTE FUNCTION reject_disciplinary_document_change()`);
    }
    await registerPermissions(q, S);
  },
  async down(q, S) {
    await q.sequelize.transaction(async transaction => {
      const rows = await q.sequelize.query('SELECT id FROM permissions WHERE name IN (:names)', {
        replacements: { names: permissions }, type: S.QueryTypes.SELECT, transaction,
      });
      if (rows.length) await q.bulkDelete('role_permissions', { permissionId: rows.map(row => row.id) }, { transaction });
      await q.bulkDelete('permissions', { name: permissions }, { transaction });
    });
    await q.dropTable(documents);
    await q.dropTable(cases);
    if (q.sequelize.getDialect() === 'postgres') await q.sequelize.query('DROP FUNCTION IF EXISTS reject_disciplinary_document_change()');
  },
};
