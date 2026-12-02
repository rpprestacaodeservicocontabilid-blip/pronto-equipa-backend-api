'use strict';

const snapshots = 'payroll_input_snapshots';
const oldFields = ['companyId', 'runId', 'employeeId'];
const newIndex = 'uq_payroll_input_preparation';

module.exports = {
  async up(q, S) {
    const id = { type: S.UUID, primaryKey: true, allowNull: false };
    const companyId = { type: S.INTEGER.UNSIGNED, allowNull: false, references: { model: 'companies', key: 'id' } };
    const employeeId = { type: S.UUID, allowNull: false };
    const dates = { createdAt: { type: S.DATE, allowNull: false }, updatedAt: { type: S.DATE, allowNull: false } };
    const version = { type: S.INTEGER, allowNull: false, defaultValue: 1 };
    await q.createTable('employee_recurring_allowances', {
      id, companyId, employeeId, code: { type: S.STRING(40), allowNull: false },
      amount: { type: S.DECIMAL(14, 2), allowNull: false },
      active: { type: S.BOOLEAN, allowNull: false, defaultValue: true }, version, ...dates,
    });
    await q.addIndex('employee_recurring_allowances', ['companyId', 'employeeId', 'code'], {
      unique: true, name: 'uq_recurring_allowance_code',
    });
    await q.createTable('payroll_preparations', {
      id, companyId, employeeId, runId: { type: S.UUID, allowNull: false },
      status: { type: S.STRING(40), allowNull: false }, version,
      key: { type: S.STRING(200), allowNull: false }, data: { type: S.JSON, allowNull: false }, ...dates,
    });
    await q.addIndex('payroll_preparations', ['companyId', 'key'], { unique: true, name: 'uq_payroll_prep_key' });
    await q.addIndex('payroll_preparations', ['companyId', 'runId', 'status'], { name: 'idx_payroll_prep_run' });

    const dialect = q.sequelize.getDialect();
    if (['mysql', 'postgres'].includes(dialect)) {
      for (const [table, field, target, name] of [
        ['employee_recurring_allowances', 'employeeId', 'employees', 'fk_recurring_employee_tenant'],
        ['payroll_preparations', 'employeeId', 'employees', 'fk_payroll_prep_employee_tenant'],
        ['payroll_preparations', 'runId', 'payroll_runs', 'fk_payroll_prep_run_tenant'],
      ]) {
        await q.addConstraint(table, { fields: ['companyId', field], type: 'foreign key', name,
          references: { table: target, fields: ['companyId', 'id'] }, onDelete: 'RESTRICT' });
      }
    }
    if (dialect === 'postgres') {
      for (const table of ['employee_recurring_allowances', 'payroll_preparations']) {
        await q.sequelize.query(`ALTER TABLE "${table}" ENABLE ROW LEVEL SECURITY`);
        await q.sequelize.query(`ALTER TABLE "${table}" FORCE ROW LEVEL SECURITY`);
        await q.sequelize.query(`CREATE POLICY "${table}_tenant" ON "${table}"
          USING ("companyId" = NULLIF(current_setting('app.current_tenant', true), '')::integer)
          WITH CHECK ("companyId" = NULLIF(current_setting('app.current_tenant', true), '')::integer)`);
      }
    }
    await q.addColumn('payroll_runs', 'preparationVersion', version);
    await q.addColumn(snapshots, 'preparationVersion', version);
    const existing = (await q.showIndex(snapshots)).find(index => index.unique &&
      index.fields.map(field => field.attribute).join(',') === oldFields.join(','));
    if (!existing) throw new Error('Original payroll input unique index is missing.');
    await q.addIndex(snapshots, [...oldFields, 'preparationVersion'], { unique: true, name: newIndex });
    await q.removeIndex(snapshots, existing.name);
  },
  async down(q) {
    await q.addIndex(snapshots, oldFields, { unique: true, name: 'uq_payroll_input_employee' });
    await q.removeIndex(snapshots, newIndex);
    await q.removeColumn(snapshots, 'preparationVersion');
    await q.removeColumn('payroll_runs', 'preparationVersion');
    await q.dropTable('payroll_preparations');
    await q.dropTable('employee_recurring_allowances');
  },
};
