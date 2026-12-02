import { Op } from 'sequelize';
import { ConflictError, NotFoundError } from '../../../../shared/errors/app.error';
import { withAbsenceTenant } from '../../../attendance/infrastructure/persistence/repositories/sequelize-absence.repository';
import { EmployeeProfileSectionModel } from '../../../employees/infrastructure/persistence/models/employee-administration.model';
import { EmployeeModel } from '../../../employees/infrastructure/persistence/models/employee.model';
import { OrganizationRecordModel } from '../../../organization/infrastructure/persistence/models/organization-record.model';
import { CompanyModel } from '../../../tenancy/infrastructure/persistence/models/company.model';
import {
  assertDeclarationIdentity, assertEmploymentEligibility, declarationNet, validateDeclarationTerms,
  type DeclarationTerms, type EmploymentDeclaration,
} from '../../domain/employment-declaration';
import { fiscalText } from '../../domain/monthly-payroll-export';
import { civilDate } from '../../domain/payroll-preparation';
import { PayrollEmployeeResultModel, PayrollInputSnapshotModel, PayrollPeriodModel, PayrollRunModel } from '../persistence/models/payroll.models';
import { PayrollClosing } from '../persistence/models/payroll-workflow.models';
import { verifyClosedPayrollResult } from './sequelize-payroll-documents';

export function loadEmploymentDeclaration(companyId: number, input: DeclarationTerms): Promise<EmploymentDeclaration> {
  const terms = validateDeclarationTerms(input);
  const { employeeId, referenceMonth, issueDate } = terms;
  return withAbsenceTenant(companyId, async transaction => {
    const [company, employee, tax] = await Promise.all([
      CompanyModel.findByPk(companyId, { transaction }),
      EmployeeModel.findOne({ where: { companyId, id: employeeId }, transaction }),
      EmployeeProfileSectionModel.findOne({ where: { companyId, employeeId, section: 'tax' }, transaction }),
    ]);
    if (!company || !employee) throw new NotFoundError('Trabalhador da empresa');
    const admissionDate = civilDate(employee.admissionDate);
    assertEmploymentEligibility({
      status: employee.status, archivedAt: employee.archivedAt, admissionDate,
      terminationDate: employee.terminationDate == null ? null : civilDate(employee.terminationDate),
    }, issueDate);
    const job = employee.jobFunctionId
      ? (await OrganizationRecordModel.findOne({ where: { companyId, id: employee.jobFunctionId, type: 'JOB_FUNCTION' }, transaction }))?.name
      : employee.jobTitle;
    const identity = {
      employerName: fiscalText(company.name), employerNif: fiscalText(company.nif),
      employeeName: [employee.firstName, employee.lastName].map(fiscalText).filter(Boolean).join(' '),
      employeeNif: fiscalText((tax?.content as { nif?: string } | undefined)?.nif),
      job: fiscalText(job),
    };
    assertDeclarationIdentity(identity);
    const [year, month] = referenceMonth.split('-').map(Number);
    const runs = (await PayrollRunModel.findAll({
      where: { companyId, year, month, status: 'CLOSED', runType: { [Op.ne]: 'SIMULATION' } },
      order: [['sequence', 'ASC']], transaction,
    })).filter(run => run.employeeIds.includes(employeeId));
    if (!runs.length) throw new ConflictError('O trabalhador não tem fechos salariais no mês de referência.');
    const runIds = runs.map(run => run.id);
    const where = { companyId, employeeId, runId: runIds };
    const [periods, closings, results, snapshots] = await Promise.all([
      PayrollPeriodModel.findAll({ where: { companyId, id: runs.map(run => run.periodId) }, transaction }),
      PayrollClosing.findAll({ where: { companyId, runId: runIds, status: 'CLOSED' }, transaction }),
      PayrollEmployeeResultModel.findAll({ where, transaction }),
      PayrollInputSnapshotModel.findAll({ where, transaction }),
    ]);
    const evidenceById = new Map(snapshots.map(snapshot => [snapshot.get('id'), snapshot]));
    const net = declarationNet(runs.map(run => {
      const period = periods.find(row => row.id === run.periodId);
      const matches = closings.filter(row => row.runId === run.id);
      const result = results.filter(row => row.get('runId') === run.id);
      const originals = matches[0]?.data.results as Array<Record<string, unknown>> | undefined;
      if (!period?.startDate.startsWith(referenceMonth + '-') || !period.endDate.startsWith(referenceMonth + '-') ||
          matches.length !== 1 || result.length !== 1 || !Array.isArray(originals) || originals.length !== run.employeeIds.length)
        throw new ConflictError(`A documentação salarial do fecho ${run.id} está incompleta ou não corresponde ao mês.`);
      const original = originals.filter(row => row.employeeId === employeeId);
      if (original.length !== 1 || original[0].id !== result[0].get('id'))
        throw new ConflictError(`O trabalhador não tem um resultado único no fecho ${run.id}.`);
      const calculation = verifyClosedPayrollResult(companyId, run, result[0], original[0], evidenceById, period);
      return { id: run.id, net: calculation.netAmount };
    }));
    return { ...terms, ...identity, admissionDate, net };
  });
}
