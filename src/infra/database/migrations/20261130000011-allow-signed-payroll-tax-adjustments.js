'use strict';

module.exports = {
  async up(q) {
    if (q.sequelize.getDialect() !== 'postgres') return;
    await q.sequelize.transaction(async transaction => {
      const [checks] = await q.sequelize.query(`SELECT conname FROM pg_constraint
        WHERE conrelid = 'payroll_employee_results'::regclass AND contype = 'c'
          AND pg_get_constraintdef(oid) LIKE '%"deductionsAmount" >=%'`, { transaction });
      for (const { conname } of checks) await q.removeConstraint('payroll_employee_results', conname, { transaction });
      await q.sequelize.query(`ALTER TABLE payroll_employee_results ADD CONSTRAINT ck_payroll_result_amounts
        CHECK ("grossAmount" >= 0 AND "netAmount" >= 0 AND "employerCostsAmount" >= 0
          AND "netAmount" = "grossAmount" - "deductionsAmount")`, { transaction });
    });
  },
  async down(q) {
    if (q.sequelize.getDialect() !== 'postgres') return;
    await q.sequelize.transaction(async transaction => {
      await q.removeConstraint('payroll_employee_results', 'ck_payroll_result_amounts', { transaction });
      await q.sequelize.query(`ALTER TABLE payroll_employee_results ADD CHECK
        ("grossAmount" >= 0 AND "deductionsAmount" >= 0 AND "netAmount" >= 0 AND "employerCostsAmount" >= 0
          AND "netAmount" = "grossAmount" - "deductionsAmount")`, { transaction });
    });
  },
};
