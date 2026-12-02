'use strict';

const { randomUUID } = require('node:crypto');

module.exports = {
  async up(q, S) {
    const dialect = q.sequelize.getDialect();
    const key = name => q.queryGenerator.quoteIdentifier(name);
    await q.createTable('payroll_years', {
      id: { type: S.UUID, primaryKey: true, allowNull: false },
      companyId: { type: S.INTEGER.UNSIGNED, allowNull: false,
        references: { model: 'companies', key: 'id' }, onDelete: 'RESTRICT' },
      year: { type: S.INTEGER, allowNull: false },
      createdAt: { type: S.DATE, allowNull: false },
    });
    await q.addIndex('payroll_years', ['companyId', 'year'], { name: 'uq_payroll_year_tenant', unique: true });
    for (const field of ['year', 'month', 'sequence'])
      await q.addColumn('payroll_runs', field, { type: S.INTEGER, allowNull: true });
    await q.addColumn('payroll_runs', 'monthlyPreparation', { type: S.BOOLEAN, allowNull: false, defaultValue: false });
    await q.addColumn('payroll_runs', 'approvalResetVersion', { type: S.INTEGER, allowNull: false, defaultValue: 0 });
    const [companies] = await q.sequelize.query('SELECT id FROM companies');
    const backfill = async (companyId, transaction) => {
      if (dialect === 'postgres')
        await q.sequelize.query("SELECT set_config('app.current_tenant', :tenant, true)",
          { replacements: { tenant: String(companyId) }, transaction });
      const [rows] = await q.sequelize.query(
        `SELECT r.id, p.${key('startDate')} AS ${key('periodStart')}
         FROM payroll_runs r JOIN payroll_periods p ON p.id = r.${key('periodId')}
           AND p.${key('companyId')} = r.${key('companyId')}
         WHERE r.${key('companyId')} = :companyId ORDER BY r.${key('createdAt')}, r.id`,
        { replacements: { companyId }, transaction },
      );
      const years = new Set();
      const sequences = new Map();
      for (const row of rows) {
        const date = row.periodStart instanceof Date ? row.periodStart.toISOString() : String(row.periodStart);
        const year = Number(date.slice(0, 4));
        const month = Number(date.slice(5, 7));
        const competence = year * 100 + month;
        const sequence = (sequences.get(competence) ?? 0) + 1;
        sequences.set(competence, sequence);
        years.add(year);
        await q.bulkUpdate('payroll_runs', { year, month, sequence }, { companyId, id: row.id }, { transaction });
      }
      if (years.size) await q.bulkInsert('payroll_years',
        [...years].map(year => ({ id: randomUUID(), companyId, year, createdAt: new Date() })), { transaction });
    };
    if (dialect === 'postgres') {
      await q.sequelize.transaction(async transaction => {
        await q.sequelize.query('ALTER TABLE payroll_runs DISABLE TRIGGER payroll_closed_run', { transaction });
        for (const { id } of companies) await backfill(id, transaction);
        await q.sequelize.query('ALTER TABLE payroll_runs ENABLE TRIGGER payroll_closed_run', { transaction });
      });
    } else {
      const maintainGuard = dialect === 'mysql';
      if (maintainGuard) {
        const columns = Object.keys(await q.describeTable('payroll_runs'));
        const unchanged = columns.filter(name => !['year', 'month', 'sequence'].includes(name))
          .map(name => `(OLD.${key(name)} <=> NEW.${key(name)})`).join(' AND ');
        await q.sequelize.query(`CREATE TRIGGER mysql_payroll_runs_year_backfill
          BEFORE UPDATE ON payroll_runs FOR EACH ROW BEGIN
            IF OLD.status = 'CLOSED' AND NOT (
              OLD.year IS NULL AND OLD.month IS NULL AND OLD.sequence IS NULL
              AND NEW.year IS NOT NULL AND NEW.month IS NOT NULL AND NEW.sequence IS NOT NULL
              AND NEW.month BETWEEN 1 AND 12 AND NEW.sequence > 0 AND ${unchanged}
            ) THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Closed payroll runs are immutable'; END IF;
          END`);
        await q.sequelize.query('DROP TRIGGER IF EXISTS mysql_payroll_runs_closed_update');
      }
      try {
        for (const { id } of companies)
          await q.sequelize.transaction(transaction => backfill(id, transaction));
      } finally {
        if (maintainGuard) {
          await q.sequelize.query(`CREATE TRIGGER mysql_payroll_runs_closed_update
            BEFORE UPDATE ON payroll_runs FOR EACH ROW BEGIN
              IF OLD.status = 'CLOSED' THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Closed payroll runs are immutable'; END IF;
            END`);
          await q.sequelize.query('DROP TRIGGER mysql_payroll_runs_year_backfill');
        }
      }
    }
    for (const field of ['year', 'month', 'sequence'])
      await q.changeColumn('payroll_runs', field, { type: S.INTEGER, allowNull: false });
    await q.addIndex('payroll_runs', ['companyId', 'year', 'month', 'sequence'], {
      name: 'uq_payroll_month_sequence', unique: true,
    });
    if (dialect !== 'sqlite')
      await q.addConstraint('payroll_runs', { fields: ['companyId', 'year'], type: 'foreign key',
        name: 'fk_payroll_run_year_tenant', references: { table: 'payroll_years', fields: ['companyId', 'year'] },
        onDelete: 'RESTRICT' });
    if (dialect === 'postgres') {
      await q.sequelize.query('ALTER TABLE payroll_years ENABLE ROW LEVEL SECURITY');
      await q.sequelize.query('ALTER TABLE payroll_years FORCE ROW LEVEL SECURITY');
      await q.sequelize.query(`CREATE POLICY payroll_years_tenant ON payroll_years
        USING ("companyId" = NULLIF(current_setting('app.current_tenant', true), '')::integer)
        WITH CHECK ("companyId" = NULLIF(current_setting('app.current_tenant', true), '')::integer)`);
    }
  },
  async down(q) {
    if (q.sequelize.getDialect() !== 'sqlite')
      await q.removeConstraint('payroll_runs', 'fk_payroll_run_year_tenant');
    await q.removeIndex('payroll_runs', 'uq_payroll_month_sequence');
    for (const field of ['approvalResetVersion', 'monthlyPreparation', 'sequence', 'month', 'year'])
      await q.removeColumn('payroll_runs', field);
    await q.dropTable('payroll_years');
  },
};
