import { Op } from 'sequelize';
import { ConflictError } from '../../../../shared/errors/app.error';
import { withAbsenceTenant } from '../../../attendance/infrastructure/persistence/repositories/sequelize-absence.repository';
import { EmployeeProfileSectionModel } from '../../../employees/infrastructure/persistence/models/employee-administration.model';
import { CompanyModel } from '../../../tenancy/infrastructure/persistence/models/company.model';
import type { PayrollInputSnapshot } from '../../application/ports/payroll-calculator.port';
import { fiscalText, irtWorkLocation, type MonthlyPayrollEntry, type PayrollFiscalIdentity } from '../../domain/monthly-payroll-export';
import { PayrollPeriod } from '../../domain/payroll';
import type { PayrollSalaryPreparation } from '../../domain/payroll-preparation';
import { hash, signedCents, validateCalculation } from '../../domain/payroll-result';
import { PayrollEmployeeResultModel, PayrollInputSnapshotModel, PayrollPeriodModel, PayrollRunModel } from '../persistence/models/payroll.models';
import { PayrollClosing, PayrollIssue, PayrollItem } from '../persistence/models/payroll-workflow.models';

const ready = new Set(['READY_FOR_REVIEW', 'SUBMITTED', 'APPROVED', 'CLOSED']);
const amounts = ['grossAmount', 'deductionsAmount', 'netAmount', 'employerCostsAmount'] as const;

export function loadMonthlyPayroll(companyId: number, month: string, profile: 'IRT' | 'INSS') {
  return withAbsenceTenant(companyId, async transaction => {
    const company = await CompanyModel.findByPk(companyId, { transaction });
    if (!company) throw new ConflictError('Empresa indisponível para exportação mensal.');
    const companyNif = fiscalText(company.nif).toUpperCase();
    const [year, monthNumber] = month.split('-').map(Number);
    const runs = await PayrollRunModel.findAll({
      where: { companyId, year, month: monthNumber, runType: { [Op.ne]: 'SIMULATION' },
        status: { [Op.notIn]: ['ANNULLED', 'CANCELLED', 'REJECTED'] } },
      order: [['sequence', 'ASC']], transaction,
    });
    if (!runs.length || runs.some(run => !ready.has(run.status)))
      throw new ConflictError('O mês deve ter processamentos calculados e todos os processamentos activos devem estar completos.');

    const runIds = runs.map(run => run.id);
    const employeeIds = [...new Set(runs.flatMap(run => run.employeeIds))];
    const [periods, results, inputs, items, issues, closings, taxProfiles] = await Promise.all([
      PayrollPeriodModel.findAll({ where: { companyId, id: runs.map(run => run.periodId) }, transaction }),
      PayrollEmployeeResultModel.findAll({ where: { companyId, runId: runIds }, transaction }),
      PayrollInputSnapshotModel.findAll({ where: { companyId, runId: runIds }, transaction }),
      PayrollItem.findAll({ where: { companyId, runId: runIds }, transaction }),
      PayrollIssue.count({ where: { companyId, runId: runIds, status: 'OPEN' }, transaction }),
      PayrollClosing.findAll({ where: { companyId, runId: runIds, status: 'CLOSED' }, transaction }),
      EmployeeProfileSectionModel.findAll({ where: { companyId, employeeId: employeeIds, section: 'tax' }, transaction }),
    ]);
    if (issues) throw new ConflictError('Existem pendências de cálculo nos processamentos do mês.');
    const evidenceById = new Map(inputs.map(input => [input.get('id'), input]));
    const taxByEmployee = new Map(taxProfiles.map(profile => [profile.employeeId, profile]));
    const entries: MonthlyPayrollEntry[] = [];
    for (const run of runs) {
      const period = periods.find(row => row.id === run.periodId);
      const runResults = results.filter(row => row.get('runId') === run.id);
      const runItems = items.filter(item => item.runId === run.id);
      const resultEmployees = new Set(runResults.map(row => row.get('employeeId')));
      const itemEmployees = new Set(runItems.map(row => row.employeeId));
      const frozen = closings.find(row => row.runId === run.id)?.data.results as Array<Record<string, unknown>> | undefined;
      if (!period || !PayrollPeriod.isFullMonth(period.startDate, period.endDate) || !period.startDate.startsWith(month) ||
          !run.employeeIds.length || runResults.length !== run.employeeIds.length || runItems.length !== run.employeeIds.length ||
          !run.employeeIds.every(employee => resultEmployees.has(employee) && itemEmployees.has(employee)) ||
          runItems.some(item => item.status !== 'COMPLETED') ||
          (run.status === 'CLOSED' && (!Array.isArray(frozen) || frozen.length !== runResults.length)))
        throw new ConflictError(`Processamento ${run.id} incompleto ou fora da competência mensal.`);

      const frozenResults = new Map(frozen?.map(result => [result.id, result]));
      for (const row of runResults) {
        const employeeId = String(row.get('employeeId'));
        const snapshot = row.get('calculationSnapshot') as Record<string, unknown>;
        let calculation: ReturnType<typeof validateCalculation>;
        try {
          calculation = validateCalculation(snapshot);
        } catch {
          throw new ConflictError(`As rubricas e os totais do trabalhador ${employeeId} não reconciliam.`);
        }
        const evidence = evidenceById.get(snapshot.inputSnapshotId);
        const input = evidence?.get('snapshotData') as PayrollInputSnapshot | undefined;
        if (!evidence || !input || Number(evidence.get('preparationVersion')) !== run.preparationVersion ||
            evidence.get('runId') !== run.id || evidence.get('employeeId') !== employeeId ||
            evidence.get('inputHash') !== snapshot.inputHash || row.get('currency') !== 'AOA' ||
            calculation.employeeId !== employeeId || calculation.simulation ||
            amounts.some(field => signedCents(String(row.get(field))) !== signedCents(calculation[field])))
          throw new ConflictError(`O cálculo do trabalhador ${employeeId} diverge da preparação ou dos valores gravados.`);
        const { inputSnapshotId, inputHash, ...source } = input;
        if (inputSnapshotId !== snapshot.inputSnapshotId || inputHash !== snapshot.inputHash || hash(source) !== inputHash ||
            input.employeeId !== employeeId || input.companyId !== companyId || input.payrollRunId !== run.id ||
            input.legalRuleSetVersion !== calculation.legalRuleSetVersion ||
            input.period.startDate !== period.startDate || input.period.endDate !== period.endDate)
          throw new ConflictError(`A memória de cálculo do trabalhador ${employeeId} não reconcilia.`);
        if (run.status === 'CLOSED') {
          const original = frozenResults.get(row.get('id'));
          if (!original || Number(original.companyId) !== companyId || original.runId !== run.id ||
              original.employeeId !== employeeId || !original.calculationSnapshot || hash(original.calculationSnapshot) !== hash(snapshot) ||
              amounts.some(field => signedCents(String(original[field])) !== signedCents(calculation[field])))
            throw new ConflictError(`A memória do fecho do trabalhador ${employeeId} não reconcilia.`);
        }
        let fiscal = input.data.fiscalIdentity as PayrollFiscalIdentity | undefined;
        if (!fiscal) {
          // Earlier snapshots can only use a fiscal profile proven to predate the calculation.
          const taxProfile = taxByEmployee.get(employeeId);
          const calculatedAt = evidence.get('createdAt');
          const updatedAt = taxProfile?.get('updatedAt');
          if (!(calculatedAt instanceof Date && updatedAt instanceof Date &&
              updatedAt < calculatedAt && (profile === 'INSS' || company.updatedAt < calculatedAt)))
            throw new ConflictError(`Falta identificação fiscal histórica comprovada para o trabalhador ${employeeId}.`);
          const tax = taxProfile?.content as { nif?: string; socialSecurityNumber?: string } | undefined;
          const segments = input.data.segments as PayrollSalaryPreparation['segments'] | undefined;
          fiscal = { companyNif, nif: fiscalText(tax?.nif).toUpperCase(), inss: fiscalText(tax?.socialSecurityNumber),
            ...irtWorkLocation(segments?.[0]?.contract.terms, company.profile) };
        }
        const person = input.data.employee as { firstName?: string; lastName?: string; admissionDate?: string } | undefined;
        const salary = input.data.salaryHistory as { baseSalary?: string } | undefined;
        entries.push({ runId: run.id, employeeId, name: [person?.firstName, person?.lastName].map(fiscalText).filter(Boolean).join(' '),
          admissionDate: person?.admissionDate, fiscal, originalBase: fiscalText(salary?.baseSalary),
          payrollRegime: input.data.payrollRegime, calculation });
      }
    }
    return { companyNif, inssRegistration: fiscalText(company.profile?.inssRegistration), entries };
  });
}
