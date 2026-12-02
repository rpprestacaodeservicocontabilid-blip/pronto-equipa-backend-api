'use strict';

const protectedResults = ['payroll_employee_results', 'payroll_result_lines', 'payroll_adjustments'];
const table = 'payroll_annulments';

async function mysql(q) {
  const sql = statement => q.sequelize.query(statement);
  const trigger = (name, relation, action, body) =>
    sql(`CREATE TRIGGER IF NOT EXISTS ${name} BEFORE ${action} ON ${relation} FOR EACH ROW BEGIN ${body} END`);
  const reject = message => `SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='${message}';`;
  for (const op of ['UPDATE', 'DELETE'])
    await trigger(`mysql_payroll_annulments_${op.toLowerCase()}`, table, op, reject('Payroll annulment evidence is immutable'));
  const fields = Object.keys(await q.describeTable('payroll_runs')).filter(field => !['status', 'version', 'updatedAt'].includes(field));
  const unchanged = fields.map(field => {
    const column = q.queryGenerator.quoteIdentifier(field);
    return `(OLD.${column} <=> NEW.${column})`;
  }).join(' AND ');
  await trigger('mysql_payroll_runs_annulment_update', 'payroll_runs', 'UPDATE', `
    IF OLD.status = 'ANNULLED' OR
      (NEW.status = 'ANNULLED' AND OLD.status <> 'CLOSED') OR (OLD.status = 'CLOSED' AND NOT (
        NEW.status = 'ANNULLED' AND NEW.version = OLD.version + 1 AND ${unchanged}
        AND EXISTS (SELECT 1 FROM payroll_annulments a WHERE a.companyId = OLD.companyId AND a.runId = OLD.id AND a.status = 'ANNULLED')
      )) THEN ${reject('Closed or annulled payroll is immutable')} END IF;`);
  await sql('DROP TRIGGER IF EXISTS mysql_payroll_runs_closed_update');
  await trigger('mysql_payroll_runs_annulled_delete', 'payroll_runs', 'DELETE',
    `IF OLD.status = 'ANNULLED' THEN ${reject('Annulled payroll is immutable')} END IF;`);
  for (const relation of protectedResults) {
    for (const operation of ['INSERT', 'UPDATE', 'DELETE']) {
      const sides = operation === 'UPDATE' ? ['OLD', 'NEW'] : [operation === 'INSERT' ? 'NEW' : 'OLD'];
      const conditions = sides.map(side => `EXISTS(SELECT 1 FROM payroll_runs
        WHERE id=${side}.runId AND companyId=${side}.companyId AND status='ANNULLED')`);
      await trigger(`mysql_${relation}_${operation.toLowerCase()}_annulled`, relation, operation,
        `IF ${conditions.join(' OR ')} THEN ${reject('Annulled payroll results are immutable')} END IF;`);
    }
  }
  const check = (join, filter) => `SELECT r.status INTO payrollStatus FROM payroll_runs r
    JOIN payroll_employee_results e ON e.companyId = r.companyId AND e.runId = r.id ${join}
    WHERE r.companyId = NEW.companyId AND ${filter} FOR UPDATE;
    IF payrollStatus IS NULL OR payrollStatus <> 'CLOSED' THEN ${reject('Payment requires an active payroll closing')} END IF;`;
  await trigger('mysql_payment_instruction_active_payroll', 'payment_instructions', 'INSERT',
    `DECLARE payrollStatus VARCHAR(30); ${check('', 'e.id = NEW.payrollResultId')}`);
  const orderCheck = check('JOIN payment_instructions i ON i.companyId = e.companyId AND i.payrollResultId = e.id',
    'i.id = NEW.instructionId');
  await trigger('mysql_payment_order_active_payroll_insert', 'payroll_payment_orders', 'INSERT',
    `DECLARE payrollStatus VARCHAR(30); ${orderCheck}`);
  await trigger('mysql_payment_order_active_payroll_submit', 'payroll_payment_orders', 'UPDATE',
    `DECLARE payrollStatus VARCHAR(30); IF NEW.status = 'SUBMITTED' AND OLD.status <> 'SUBMITTED' THEN ${orderCheck} END IF;`);
}

async function postgres(q) {
  const sql = statement => q.sequelize.query(statement);
  await sql('ALTER TABLE payroll_annulments ENABLE ROW LEVEL SECURITY');
  await sql('ALTER TABLE payroll_annulments FORCE ROW LEVEL SECURITY');
  await sql(`CREATE POLICY payroll_annulments_tenant ON payroll_annulments USING
    ("companyId" = NULLIF(current_setting('app.current_tenant', true), '')::integer) WITH CHECK
    ("companyId" = NULLIF(current_setting('app.current_tenant', true), '')::integer)`);
  await sql('CREATE TRIGGER payroll_annulments_immutable BEFORE UPDATE OR DELETE ON payroll_annulments FOR EACH ROW EXECUTE FUNCTION payroll_immutable_evidence()');
  await sql(`CREATE OR REPLACE FUNCTION payroll_protect_closed_run() RETURNS trigger AS $$
    BEGIN
      IF TG_OP = 'DELETE' THEN
        IF OLD.status IN ('CLOSED', 'ANNULLED') THEN RAISE EXCEPTION 'Closed or annulled payroll is immutable'; END IF;
        RETURN OLD;
      END IF;
      IF OLD.status = 'ANNULLED' OR (NEW.status = 'ANNULLED' AND OLD.status <> 'CLOSED') OR (OLD.status = 'CLOSED' AND NOT (
        NEW.status = 'ANNULLED' AND NEW.version = OLD.version + 1
        AND (to_jsonb(OLD) - ARRAY['status', 'version', 'updatedAt']) = (to_jsonb(NEW) - ARRAY['status', 'version', 'updatedAt'])
        AND EXISTS (SELECT 1 FROM payroll_annulments a WHERE a."companyId" = OLD."companyId" AND a."runId" = OLD.id AND a.status = 'ANNULLED')
      )) THEN RAISE EXCEPTION 'Closed or annulled payroll is immutable'; END IF;
      RETURN NEW;
    END; $$ LANGUAGE plpgsql`);
  await sql(`CREATE OR REPLACE FUNCTION payroll_protect_closed_result() RETURNS trigger AS $$
    BEGIN
      IF TG_OP <> 'INSERT' AND EXISTS (SELECT 1 FROM payroll_runs WHERE id = OLD."runId" AND "companyId" = OLD."companyId"
        AND status IN ('CLOSED', 'ANNULLED')) THEN RAISE EXCEPTION 'Payroll results are immutable'; END IF;
      IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
      IF EXISTS (SELECT 1 FROM payroll_runs WHERE id = NEW."runId" AND "companyId" = NEW."companyId"
        AND status IN ('CLOSED', 'ANNULLED')) THEN RAISE EXCEPTION 'Payroll results are immutable'; END IF;
      RETURN NEW;
    END; $$ LANGUAGE plpgsql`);
  await sql(`CREATE FUNCTION payroll_payment_requires_closed() RETURNS trigger AS $$
    DECLARE payroll_status varchar(30);
    BEGIN
      IF TG_TABLE_NAME = 'payment_instructions' THEN
        SELECT r.status INTO payroll_status FROM payroll_runs r JOIN payroll_employee_results e
          ON e."companyId"=r."companyId" AND e."runId"=r.id
          WHERE r."companyId"=NEW."companyId" AND e.id=NEW."payrollResultId" FOR UPDATE OF r;
      ELSE
        IF TG_OP = 'UPDATE' AND (NEW.status <> 'SUBMITTED' OR OLD.status = 'SUBMITTED') THEN RETURN NEW; END IF;
        SELECT r.status INTO payroll_status FROM payroll_runs r JOIN payroll_employee_results e
          ON e."companyId"=r."companyId" AND e."runId"=r.id JOIN payment_instructions i
          ON i."companyId"=e."companyId" AND i."payrollResultId"=e.id
          WHERE r."companyId"=NEW."companyId" AND i.id=NEW."instructionId" FOR UPDATE OF r;
      END IF;
      IF payroll_status IS DISTINCT FROM 'CLOSED' THEN RAISE EXCEPTION 'Payment requires an active payroll closing'; END IF;
      RETURN NEW;
    END; $$ LANGUAGE plpgsql`);
  await sql('CREATE TRIGGER payment_instruction_active_payroll BEFORE INSERT ON payment_instructions FOR EACH ROW EXECUTE FUNCTION payroll_payment_requires_closed()');
  await sql('CREATE TRIGGER payment_order_active_payroll BEFORE INSERT OR UPDATE ON payroll_payment_orders FOR EACH ROW EXECUTE FUNCTION payroll_payment_requires_closed()');
}

module.exports = {
  async up(q, S) {
    const dialect = q.sequelize.getDialect();
    await q.createTable(table, {
      id: { type: S.UUID, primaryKey: true, allowNull: false },
      companyId: { type: S.INTEGER.UNSIGNED, allowNull: false, references: { model: 'companies', key: 'id' } },
      runId: { type: S.UUID, allowNull: false },
      employeeId: { type: S.UUID, allowNull: true },
      status: { type: S.STRING(40), allowNull: false },
      version: { type: S.INTEGER, allowNull: false },
      key: { type: S.STRING(200), allowNull: false },
      data: { type: S.JSON, allowNull: false },
      createdAt: { type: S.DATE, allowNull: false },
      updatedAt: { type: S.DATE, allowNull: false },
    });
    await q.addIndex(table, ['companyId', 'runId'], { name: 'uq_payroll_annulment_run', unique: true });
    if (dialect !== 'sqlite') await q.addConstraint(table, { fields: ['companyId', 'runId'], type: 'foreign key',
      name: 'fk_payroll_annulment_run', references: { table: 'payroll_runs', fields: ['companyId', 'id'] }, onDelete: 'RESTRICT' });
    if (dialect === 'mysql') await mysql(q);
    if (dialect === 'postgres') await postgres(q);
  },
  async down() {
    throw new Error('Payroll annulment evidence is retained. Reversal requires a reconciled maintenance migration.');
  },
};
