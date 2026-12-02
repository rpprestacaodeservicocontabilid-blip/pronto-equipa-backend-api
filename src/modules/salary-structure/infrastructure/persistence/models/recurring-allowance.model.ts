import { DataTypes, Model } from 'sequelize';
import { sequelize } from '../../../../../infra/database';
import type { RecurringAllowanceCode } from '../../../domain/recurring-allowance';

export class RecurringAllowanceModel extends Model {
  declare id: string;
  declare companyId: number;
  declare employeeId: string;
  declare code: RecurringAllowanceCode;
  declare amount: string;
  declare active: boolean;
  declare version: number;
}

RecurringAllowanceModel.init({
  id: { type: DataTypes.UUID, primaryKey: true, allowNull: false },
  companyId: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false },
  employeeId: { type: DataTypes.UUID, allowNull: false },
  code: { type: DataTypes.STRING(40), allowNull: false },
  amount: { type: DataTypes.DECIMAL(14, 2), allowNull: false },
  active: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
  version: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 1 },
}, { sequelize, tableName: 'employee_recurring_allowances',
  indexes: [{ unique: true, fields: ['companyId', 'employeeId', 'code'], name: 'uq_recurring_allowance_code' }] });
