import { z } from 'zod';
import { ValidationError } from '../../../shared/errors/app.error';
import { CONTRACT_STATUSES } from '../../contracts/domain/aggregates/employment-contract.aggregate';
import { APPROVED_LEAVE_STATUSES, LEAVE_STATUSES } from '../../leave/domain/value-objects/leave-status.vo';
import type { ReportFilters } from '../application/dto/report-filters';
import type { ReportDefinition } from './report-catalog';

const day = z.iso.date().refine(value => value >= '1000-01-01');
const paymentStatuses = ['DRAFT', 'PENDING_APPROVAL', 'APPROVED', 'SUBMITTED', 'PROCESSING', 'SETTLED', 'RECONCILED',
  'REJECTED', 'CANCELLED', 'SUBMISSION_UNKNOWN', 'FAILED', 'RETURNED', 'PARTIALLY_SETTLED', 'RECONCILIATION_EXCEPTION'];
const statesBySource: Record<string, readonly string[]> = {
  employees: ['ACTIVE', 'SUSPENDED', 'ON_LEAVE', 'TERMINATED'],
  contracts: CONTRACT_STATUSES,
  leave: LEAVE_STATUSES,
  payroll: ['CLOSED'],
  payments: paymentStatuses,
  loans: ['DRAFT', 'PENDING_DISBURSEMENT', 'DISBURSEMENT_FAILED', 'ACTIVE', 'SUSPENDED', 'SETTLED', 'CANCELLED'],
  payslips: ['PENDING', 'GENERATING', 'GENERATED', 'VALIDATED', 'PUBLISHED', 'SUPERSEDED',
    'GENERATION_FAILED', 'PUBLICATION_FAILED', 'ARCHIVED'],
};
const statesByCode: Record<string, readonly string[]> = {
  'RPT-CTR-001': ['ACTIVE'], 'RPT-CTR-002': ['ACTIVE'],
  'RPT-LEV-002': APPROVED_LEAVE_STATUSES,
  'RPT-ATT-004': ['PENDING', 'APPROVED', 'REJECTED', 'CANCELLED'],
  'RPT-PMT-003': [],
  'RPT-PSL-004': ['PENDING', 'AVAILABLE', 'SENT', 'FAILED', 'DELIVERED'],
  'RPT-PSL-006': ['PUBLISHED', 'REVOKED', 'SUPERSEDED'],
};

export function validateReportPeriod(filters: ReportFilters, report?: ReportDefinition) {
  if ((filters.from !== undefined && !day.safeParse(filters.from).success) ||
      (filters.to !== undefined && !day.safeParse(filters.to).success) ||
      (filters.from && filters.to && filters.from > filters.to))
    throw new ValidationError('Indique datas válidas, com início igual ou anterior ao fim.');
  if (filters.days !== undefined && (report?.code !== 'RPT-CTR-002' ||
      !Number.isInteger(filters.days) || filters.days < 1 || filters.days > 365))
    throw new ValidationError('O prazo de contratos deve ser um número inteiro entre 1 e 365 dias.');
  if (filters.status !== undefined) {
    const states = report && (statesByCode[report.code] ?? statesBySource[report.source]);
    if (!states?.includes(filters.status)) throw new ValidationError('Estado inválido para este relatório.');
  }
  if (filters.month !== undefined && (report || !/^[1-9]\d{3}-(0[1-9]|1[0-2])$/.test(filters.month)))
    throw new ValidationError('Indique uma competência mensal válida para o painel.');
}
