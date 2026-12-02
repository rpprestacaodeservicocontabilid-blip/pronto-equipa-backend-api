'use strict';

const moves = 'recorded_payment_movements';
const commands = 'recorded_payment_commands';
const permissions = ['payments:recorded:read', 'payments:recorded:manage'];

async function grant(q, S) {
  await q.sequelize.transaction(async transaction => {
    const quote = name => q.queryGenerator.quoteIdentifier(name);
    const select = (sql, replacements) => q.sequelize.query(sql,
      { replacements, transaction, type: S.QueryTypes.SELECT });
    const now = new Date();
    const existing = await select('SELECT id, name FROM permissions WHERE name IN (:names)', { names: permissions });
    const registered = new Set(existing.map(row => row.name));
    const missing = permissions.filter(name => !registered.has(name));
    if (missing.length) await q.bulkInsert('permissions', missing.map(name => ({
      name, description: name, resource: 'payments:recorded', action: name.split(':').pop(),
      scope: 'TENANT', isSystem: true, createdAt: now, updatedAt: now,
    })), { transaction });
    const allowed = await select('SELECT id FROM permissions WHERE name IN (:names)', { names: permissions });
    const roles = await select(`SELECT id FROM roles WHERE ${quote('companyId')} IS NULL AND ${quote('isSystem')} = TRUE
      AND name IN ('ADMIN', 'SUPER_ADMIN')`);
    for (const role of roles) {
      const links = await select(`SELECT ${quote('permissionId')} AS permission_id FROM role_permissions
        WHERE ${quote('roleId')} = :roleId`, { roleId: role.id });
      const ids = new Set(links.map(row => row.permission_id));
      const additions = allowed.filter(row => !ids.has(row.id));
      if (additions.length) await q.bulkInsert('role_permissions',
        additions.map(row => ({ roleId: role.id, permissionId: row.id, createdAt: now })), { transaction });
    }
  });
}

module.exports = {
  async up(q, S) {
    const dialect = q.sequelize.getDialect();
    const id = () => ({ type: S.UUID, allowNull: false });
    const base = {
      id: { ...id(), primaryKey: true },
      companyId: { type: S.INTEGER.UNSIGNED, allowNull: false, references: { model: 'companies', key: 'id' } },
      createdAt: { type: S.DATE, allowNull: false },
    };
    await q.createTable(moves, {
      ...base, resultId: id(), originalId: { ...id(), allowNull: true },
      amount: { type: S.DECIMAL(18, 2), allowNull: false },
      paymentDate: { type: S.DATEONLY, allowNull: false },
      method: { type: S.STRING(20), allowNull: false },
      reference: { type: S.STRING(200), allowNull: false },
      reason: { type: S.STRING(1000), allowNull: true },
      createdBy: { type: S.INTEGER, allowNull: false },
    });
    await q.createTable(commands, {
      ...base,
      keyHash: { type: S.STRING(64), allowNull: false },
      requestHash: { type: S.STRING(64), allowNull: false },
      response: { type: S.JSON, allowNull: false },
    });
    await q.addIndex(moves, ['companyId', 'id'], { unique: true, name: 'uq_recorded_payment_company_id' });
    await q.addIndex(moves, ['companyId', 'originalId'], { unique: true, name: 'uq_recorded_payment_reversal' });
    await q.addIndex(moves, ['companyId', 'resultId'], { name: 'ix_recorded_payment_result' });
    await q.addIndex(commands, ['companyId', 'keyHash'], { unique: true, name: 'uq_recorded_payment_command' });
    const sql = statement => q.sequelize.query(statement);
    if (dialect !== 'sqlite') {
      for (const [column, target] of [['resultId', 'payroll_employee_results'], ['originalId', moves]]) {
        await q.addConstraint(moves, { fields: ['companyId', column], type: 'foreign key',
          name: `fk_recorded_payment_${column}`, references: { table: target, fields: ['companyId', 'id'] },
          onDelete: 'RESTRICT' });
      }
      const original = q.queryGenerator.quoteIdentifier('originalId');
      await sql(`ALTER TABLE ${moves} ADD CONSTRAINT ck_recorded_payment_sign CHECK
        ((${original} IS NULL AND amount > 0) OR (${original} IS NOT NULL AND amount < 0))`);
    }
    if (dialect === 'mysql') {
      for (const table of [moves, commands]) for (const action of ['UPDATE', 'DELETE'])
        await sql(`CREATE TRIGGER ${table}_${action.toLowerCase()} BEFORE ${action} ON ${table}
          FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='Recorded payroll payment evidence is immutable'`);
      const checked = `SELECT e.id INTO resultKey FROM payment_instructions i
        JOIN payroll_employee_results e ON e.companyId=i.companyId AND e.id=i.payrollResultId
        JOIN payroll_runs r ON r.companyId=e.companyId AND r.id=e.runId
        WHERE i.companyId=NEW.companyId AND i.id=NEW.instructionId FOR UPDATE;
        SELECT COALESCE(SUM(amount), 0) INTO recorded FROM ${moves} WHERE companyId=NEW.companyId AND resultId=resultKey FOR UPDATE;
        IF recorded <> 0 THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='Payment already recorded outside the bank provider'; END IF;`;
      for (const action of ['INSERT', 'UPDATE']) {
        await sql(`CREATE TRIGGER payroll_order_recorded_${action.toLowerCase()} BEFORE ${action} ON payroll_payment_orders
          FOR EACH ROW BEGIN DECLARE resultKey CHAR(36); DECLARE recorded DECIMAL(24,2);
          ${action === 'UPDATE' ? "IF NEW.status='SUBMITTED' AND OLD.status<>'SUBMITTED' THEN " : ''}
          ${checked}${action === 'UPDATE' ? ' END IF;' : ''} END`);
      }
    }
    if (dialect === 'postgres') {
      for (const table of [moves, commands]) {
        await sql(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`);
        await sql(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`);
        await sql(`CREATE POLICY ${table}_tenant ON ${table}
          USING ("companyId"=NULLIF(current_setting('app.current_tenant', true), '')::integer)
          WITH CHECK ("companyId"=NULLIF(current_setting('app.current_tenant', true), '')::integer)`);
        await sql(`CREATE TRIGGER ${table}_immutable BEFORE UPDATE OR DELETE ON ${table}
          FOR EACH ROW EXECUTE FUNCTION payroll_immutable_evidence()`);
      }
      await sql(`CREATE FUNCTION payroll_order_guard_recorded() RETURNS trigger AS $$
        DECLARE result_key uuid; recorded numeric;
        BEGIN
          IF TG_OP='UPDATE' AND (NEW.status<>'SUBMITTED' OR OLD.status='SUBMITTED') THEN RETURN NEW; END IF;
          SELECT e.id INTO result_key FROM payment_instructions i
            JOIN payroll_employee_results e ON e."companyId"=i."companyId" AND e.id=i."payrollResultId"
            JOIN payroll_runs r ON r."companyId"=e."companyId" AND r.id=e."runId"
            WHERE i."companyId"=NEW."companyId" AND i.id=NEW."instructionId" FOR UPDATE OF r;
          SELECT COALESCE(SUM(amount), 0) INTO recorded FROM ${moves} WHERE "companyId"=NEW."companyId" AND "resultId"=result_key;
          IF recorded <> 0 THEN RAISE EXCEPTION 'Payment already recorded outside the bank provider'; END IF;
          RETURN NEW;
        END; $$ LANGUAGE plpgsql`);
      await sql('CREATE TRIGGER payroll_order_recorded BEFORE INSERT OR UPDATE ON payroll_payment_orders FOR EACH ROW EXECUTE FUNCTION payroll_order_guard_recorded()');
    }
    await grant(q, S);
  },
  async down() { throw new Error('Recorded payments and reversals are retained for reconciliation.'); },
};
