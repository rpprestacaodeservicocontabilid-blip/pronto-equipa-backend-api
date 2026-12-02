'use strict';

const structureFields = ['organizationDepartmentId', 'jobFunctionId', 'costCenterId', 'workEstablishmentId'];
const employeeFields = ['archivedAt', 'normalAbsenceDayMinutes', ...structureFields];
const historyFields = ['baseSalary', ...structureFields];

module.exports = {
  async up(q, S) {
    await q.changeColumn('companies', 'name', { type: S.STRING(200), allowNull: false });
    await q.addColumn('companies', 'profile', { type: S.JSON, allowNull: true });
    await q.addColumn('companies', 'bankDetails', { type: S.JSON, allowNull: true });
    await q.addColumn('companies', 'isDemo', { type: S.BOOLEAN, allowNull: false, defaultValue: false });
    await q.addColumn('employees', 'archivedAt', { type: S.DATE, allowNull: true });
    await q.addColumn('employees', 'normalAbsenceDayMinutes', { type: S.INTEGER, allowNull: true });
    await q.addColumn('employee_professional_history', 'baseSalary', { type: S.DECIMAL(14, 2), allowNull: true });
    for (const table of ['employees', 'employee_professional_history']) {
      for (const field of structureFields) {
        await q.addColumn(table, field, { type: S.UUID, allowNull: true });
        await q.addConstraint(table, {
          fields: ['companyId', field], type: 'foreign key', name: `fk_${table === 'employees' ? 'emp' : 'emp_hist'}_${field}`,
          references: { table: 'organization_records', fields: ['companyId', 'id'] },
          onDelete: 'RESTRICT',
        });
      }
    }
  },
  async down(q, S) {
    for (const table of ['employee_professional_history', 'employees']) {
      for (const field of structureFields)
        await q.removeConstraint(table, `fk_${table === 'employees' ? 'emp' : 'emp_hist'}_${field}`);
      for (const field of table === 'employees' ? employeeFields : historyFields) await q.removeColumn(table, field);
    }
    for (const field of ['profile', 'bankDetails', 'isDemo']) await q.removeColumn('companies', field);
    await q.changeColumn('companies', 'name', { type: S.STRING(150), allowNull: false });
  },
};
