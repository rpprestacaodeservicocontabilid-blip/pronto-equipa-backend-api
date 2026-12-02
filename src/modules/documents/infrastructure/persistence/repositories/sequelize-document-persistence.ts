import {
  DocumentPersistencePort,
  DocumentRecord,
  DocumentCollection,
} from '../../../application/ports/document-persistence.port';
import {
  DocumentModel,
  DocumentVersionModel,
  DocumentUploadSessionModel,
  DocumentAssociationModel,
  DocumentValidationModel,
  DocumentAccessLogModel,
  DocumentLegalHoldModel,
  DocumentDeletionRequestModel,
  DocumentCategoryModel,
  DocumentPolicyModel,
  DocumentStorageUsageModel,
  DocumentBatchModel,
  DocumentBatchItemModel,
  DocumentExpiryAlertModel,
} from '../models/documents.models';

import { SequelizeRecordCollections } from '../../../../../shared/infrastructure/persistence/sequelize-record-collections';
import { resolveRecordTransaction } from '../../../../../shared/infrastructure/persistence/sequelize-record-store';
import { RecordStoreContext } from '../../../../../shared/application/ports/record-store.port';
import { CompanyModel } from '../../../../tenancy/infrastructure/persistence/models/company.model';
import { EmployeeModel } from '../../../../employees/infrastructure/persistence/models/employee.model';
import { EmployeeProfileSectionModel } from '../../../../employees/infrastructure/persistence/models/employee-administration.model';
import { Op } from 'sequelize';
export class SequelizeDocumentPersistence
  extends SequelizeRecordCollections<DocumentRecord, DocumentCollection>
  implements DocumentPersistencePort
{
  constructor() {
    super(
      {
        document: DocumentModel,
        documentVersion: DocumentVersionModel,
        documentUploadSession: DocumentUploadSessionModel,
        documentAssociation: DocumentAssociationModel,
        documentValidation: DocumentValidationModel,
        documentAccessLog: DocumentAccessLogModel,
        documentLegalHold: DocumentLegalHoldModel,
        documentDeletionRequest: DocumentDeletionRequestModel,
        documentCategory: DocumentCategoryModel,
        documentPolicy: DocumentPolicyModel,
        documentStorageUsage: DocumentStorageUsageModel,
        documentBatch: DocumentBatchModel,
        documentBatchItem: DocumentBatchItemModel,
        documentExpiryAlert: DocumentExpiryAlertModel,
      },
      'documents',
    );
  }

  async expirationWindows(companyId: number, context: RecordStoreContext) {
    const company = await CompanyModel.findByPk(companyId, { transaction: resolveRecordTransaction(context) });
    const windows: unknown = company?.settings?.contractExpirationWindows;
    return Array.isArray(windows)
      ? windows.filter(value => Number.isInteger(value) && value >= 1 && value <= 365)
      : [];
  }

  async identificationValidityBatch(companyId: number, context: RecordStoreContext, after?: string) {
    const transaction = resolveRecordTransaction(context);
    const profiles = await EmployeeProfileSectionModel.findAll({
      where: { companyId, section: 'identification', ...(after ? { employeeId: { [Op.gt]: after } } : {}) },
      order: [['employeeId', 'ASC']],
      limit: 100,
      transaction,
    });
    if (!profiles.length) return [];
    const employees = await EmployeeModel.findAll({
      where: { companyId, archivedAt: null, id: profiles.map(profile => profile.employeeId) },
      attributes: ['id'],
      transaction,
    });
    const activeIds = new Set(employees.map(employee => employee.id));
    return profiles.map(profile => {
      const entries = (profile.content as { entries?: Array<{ type?: string; expiresOn?: string }> })?.entries;
      return { employeeId: profile.employeeId, entries: activeIds.has(profile.employeeId) && Array.isArray(entries) ? entries : [] };
    });
  }
}
