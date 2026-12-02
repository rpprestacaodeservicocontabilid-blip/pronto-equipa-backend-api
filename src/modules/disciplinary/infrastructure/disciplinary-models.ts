import { DataTypes, Model } from 'sequelize';
import { sequelize } from '../../../infra/database';
import type { FormalDocument } from '../../../shared/infrastructure/documents/formal-document';
import type { CaseData, CaseStatus, DocumentKind } from '../domain/disciplinary-case';

export class DisciplinaryCaseModel extends Model {
  declare id: string;
  declare companyId: number;
  declare employeeId: string;
  declare reference: string;
  declare status: CaseStatus;
  declare version: number;
  declare data: CaseData;
  declare createdAt: Date;
}

export class DisciplinaryDocumentModel extends Model {
  declare id: string;
  declare companyId: number;
  declare caseId: string;
  declare caseVersion: number;
  declare kind: DocumentKind;
  declare createdBy: number;
  declare snapshot: FormalDocument;
  declare createdAt: Date;
}
export class DisciplinaryRevisionModel extends Model {}

const identity = {
  id: { type: DataTypes.UUID, primaryKey: true },
  companyId: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false },
};

DisciplinaryRevisionModel.init({
  companyId: { type: DataTypes.INTEGER.UNSIGNED, primaryKey: true },
  caseId: { type: DataTypes.UUID, primaryKey: true },
  caseVersion: { type: DataTypes.INTEGER, primaryKey: true },
  status: { type: DataTypes.STRING(32), allowNull: false },
  actorId: { type: DataTypes.INTEGER.UNSIGNED, allowNull: true },
  snapshot: { type: DataTypes.JSON, allowNull: false },
}, { sequelize, tableName: 'disciplinary_case_revisions', updatedAt: false });

DisciplinaryCaseModel.init({
  ...identity,
  employeeId: { type: DataTypes.UUID, allowNull: false },
  reference: { type: DataTypes.STRING(50), allowNull: false },
  status: { type: DataTypes.STRING(32), allowNull: false },
  version: { type: DataTypes.INTEGER, allowNull: false },
  data: { type: DataTypes.JSON, allowNull: false },
}, { sequelize, tableName: 'disciplinary_cases', indexes: [
  { unique: true, fields: ['companyId', 'id'], name: 'uq_disciplinary_case_tenant_id' },
  { unique: true, fields: ['companyId', 'reference'], name: 'uq_disciplinary_case_reference' },
  { fields: ['companyId', 'employeeId', 'createdAt'], name: 'ix_disciplinary_case_employee' },
] });

DisciplinaryDocumentModel.init({
  ...identity,
  caseId: { type: DataTypes.UUID, allowNull: false },
  caseVersion: { type: DataTypes.INTEGER, allowNull: false },
  kind: { type: DataTypes.STRING(16), allowNull: false },
  createdBy: { type: DataTypes.INTEGER, allowNull: false },
  snapshot: { type: DataTypes.JSON, allowNull: false },
}, { sequelize, tableName: 'disciplinary_documents', updatedAt: false, indexes: [
  { unique: true, fields: ['companyId', 'caseId', 'caseVersion', 'kind'], name: 'uq_disciplinary_doc_version' },
] });
