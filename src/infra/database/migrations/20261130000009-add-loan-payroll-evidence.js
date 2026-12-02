'use strict';

module.exports = {
  async up(q, S) {
    await q.addColumn('loan_applications', 'fixedInstallmentAmount', { type: S.DECIMAL(15, 2), allowNull: true });
    await q.addColumn('loan_repayments', 'payrollMonth', { type: S.STRING(7), allowNull: true });
    await q.addColumn('loan_repayments', 'payrollRunId', { type: S.UUID, allowNull: true });
    await q.addColumn('loan_repayments', 'installmentId', { type: S.UUID, allowNull: true });
    await q.addColumn('loan_repayments', 'reason', { type: S.STRING(500), allowNull: true });
    await q.addColumn('loan_repayments', 'reversalReason', { type: S.STRING(500), allowNull: true });
    await q.addIndex('loan_repayments', ['companyId', 'payrollMonth', 'payrollRunId', 'status'],
      { name: 'idx_loan_repayment_payroll_month' });
    if (['mysql', 'postgres'].includes(q.sequelize.getDialect())) {
      await q.addConstraint('loan_repayments', { fields: ['companyId', 'payrollRunId'], type: 'foreign key',
        name: 'fk_loan_repayment_payroll_tenant', references: { table: 'payroll_runs', fields: ['companyId', 'id'] },
        onDelete: 'RESTRICT' });
      await q.addConstraint('loan_repayments', { fields: ['companyId', 'installmentId'], type: 'foreign key',
        name: 'fk_loan_repayment_installment_tenant', references: { table: 'loan_installments', fields: ['companyId', 'id'] },
        onDelete: 'RESTRICT' });
    }
  },
  async down(q) {
    if (['mysql', 'postgres'].includes(q.sequelize.getDialect())) {
      await q.removeConstraint('loan_repayments', 'fk_loan_repayment_installment_tenant');
      await q.removeConstraint('loan_repayments', 'fk_loan_repayment_payroll_tenant');
    }
    await q.removeIndex('loan_repayments', 'idx_loan_repayment_payroll_month');
    for (const name of ['reversalReason', 'reason', 'installmentId', 'payrollRunId', 'payrollMonth'])
      await q.removeColumn('loan_repayments', name);
    await q.removeColumn('loan_applications', 'fixedInstallmentAmount');
  },
};
