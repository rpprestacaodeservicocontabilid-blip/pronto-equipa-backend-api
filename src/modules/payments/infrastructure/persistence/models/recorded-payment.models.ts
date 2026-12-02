import { DataTypes, Model } from 'sequelize';
import { sequelize } from '../../../../../infra/database';

export class RecordedPaymentMovement extends Model {
  declare id: string;
  declare companyId: number;
  declare resultId: string;
  declare originalId: string | null;
  declare amount: string;
  declare paymentDate: string;
  declare method: 'BANK_TRANSFER' | 'CASH' | 'CHEQUE' | 'UNSPECIFIED';
  declare reference: string;
  declare reason: string | null;
  declare createdBy: number;
}

export class RecordedPaymentCommand extends Model {
  declare requestHash: string;
  declare response: object;
}

const identity = {
  id: { type: DataTypes.UUID, primaryKey: true, allowNull: false },
  companyId: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false },
};

RecordedPaymentMovement.init({
  ...identity,
  resultId: { type: DataTypes.UUID, allowNull: false },
  originalId: { type: DataTypes.UUID, allowNull: true },
  amount: { type: DataTypes.DECIMAL(18, 2), allowNull: false },
  paymentDate: { type: DataTypes.DATEONLY, allowNull: false },
  method: { type: DataTypes.STRING(20), allowNull: false },
  reference: { type: DataTypes.STRING(200), allowNull: false },
  reason: { type: DataTypes.STRING(1000), allowNull: true },
  createdBy: { type: DataTypes.INTEGER, allowNull: false },
}, { sequelize, tableName: 'recorded_payment_movements', updatedAt: false,
  indexes: [{ fields: ['companyId', 'originalId'], unique: true }, { fields: ['companyId', 'resultId'] }] });

RecordedPaymentCommand.init({
  ...identity,
  keyHash: { type: DataTypes.STRING(64), allowNull: false },
  requestHash: { type: DataTypes.STRING(64), allowNull: false },
  response: { type: DataTypes.JSON, allowNull: false },
}, { sequelize, tableName: 'recorded_payment_commands', updatedAt: false,
  indexes: [{ fields: ['companyId', 'keyHash'], unique: true }] });
