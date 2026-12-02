'use strict';

const previousStatuses = "'DRAFT','PENDING_APPROVAL','APPROVED','ACTIVE','SUSPENDED','EXPIRED','TERMINATED','REJECTED','CANCELLED'";

async function setPostgresChecks(sequelize, includeRenewals) {
  const statuses = includeRenewals ? `${previousStatuses},'RENEWED'` : previousStatuses;
  const periodOperator = includeRenewals ? '>=' : '>';
  await sequelize.query(`ALTER TABLE "employment_contracts"
    DROP CONSTRAINT "ck_contract_status",
    DROP CONSTRAINT "ck_contract_period",
    ADD CONSTRAINT "ck_contract_status" CHECK ("status" IN (${statuses})),
    ADD CONSTRAINT "ck_contract_period" CHECK ("endDate" IS NULL OR "endDate" ${periodOperator} "startDate")`);
}

module.exports = {
  async up(q, S) {
    if (q.sequelize.getDialect() === 'mysql') {
      await q.addConstraint('employment_contracts', {
        fields: ['companyId', 'employeeId'],
        type: 'foreign key',
        name: 'fk_contract_tenant_employee',
        references: { table: 'employees', fields: ['companyId', 'id'] },
        onDelete: 'RESTRICT',
        onUpdate: 'CASCADE',
      });
    }
    await q.addColumn('employment_contracts', 'previousContractId', { type: S.UUID, allowNull: true });
    await q.addIndex('employment_contracts', ['companyId', 'previousContractId'], {
      unique: true, name: 'uq_contract_renewal_predecessor',
    });
    await q.addIndex('employment_contracts', ['companyId', 'employeeId', 'id'], {
      unique: true, name: 'uq_contract_company_employee_id',
    });
    await q.addConstraint('employment_contracts', {
      fields: ['companyId', 'employeeId', 'previousContractId'],
      type: 'foreign key',
      name: 'fk_contract_renewal_predecessor',
      references: { table: 'employment_contracts', fields: ['companyId', 'employeeId', 'id'] },
      onDelete: 'RESTRICT',
    });
    if (q.sequelize.getDialect() === 'postgres') await setPostgresChecks(q.sequelize, true);
  },
  async down(q) {
    if (q.sequelize.getDialect() === 'postgres') await setPostgresChecks(q.sequelize, false);
    await q.removeConstraint('employment_contracts', 'fk_contract_renewal_predecessor');
    await q.removeIndex('employment_contracts', 'uq_contract_renewal_predecessor');
    await q.removeIndex('employment_contracts', 'uq_contract_company_employee_id');
    await q.removeColumn('employment_contracts', 'previousContractId');
    if (q.sequelize.getDialect() === 'mysql')
      await q.removeConstraint('employment_contracts', 'fk_contract_tenant_employee');
  },
};
