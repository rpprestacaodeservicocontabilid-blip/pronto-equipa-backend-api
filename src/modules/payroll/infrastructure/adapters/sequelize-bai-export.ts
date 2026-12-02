import { Op } from 'sequelize';
import { ConflictError, NotFoundError } from '../../../../shared/errors/app.error';
import { withAbsenceTenant } from '../../../attendance/infrastructure/persistence/repositories/sequelize-absence.repository';
import { EmployeeBankAccountModel } from '../../../employees/infrastructure/persistence/models/employee-bank-account.model';
import { EmployeeModel } from '../../../employees/infrastructure/persistence/models/employee.model';
import { RecordedPayrollPayments } from '../../../payments/infrastructure/persistence/repositories/recorded-payroll-payments';
import { CompanyModel } from '../../../tenancy/infrastructure/persistence/models/company.model';
import { baiDebitNib, consolidateBaiBalances, prepareBaiBeneficiaries, validateBaiTerms } from '../../domain/bai-export';
import { hash, signedCents, validateCalculation } from '../../domain/payroll-result';
import { renderBaiWorkbook } from '../bai-workbook';
import { PayrollEmployeeResultModel, PayrollPeriodModel, PayrollRunModel } from '../persistence/models/payroll.models';
import { PayrollClosing, PayrollIssue, PayrollItem } from '../persistence/models/payroll-workflow.models';

const ready = new Set(['READY_FOR_REVIEW', 'SUBMITTED', 'APPROVED', 'CLOSED']);
const amounts = ['grossAmount', 'deductionsAmount', 'netAmount', 'employerCostsAmount'] as const;
const payments = new RecordedPayrollPayments();

export async function exportBai(companyId: number, input: { periodId: string; runIds?: string[]; paymentDate: string; reference: string }) {
  const terms = validateBaiTerms(input.paymentDate, input.reference);
  const prepared = await withAbsenceTenant(companyId, async transaction => {
    const period = await PayrollPeriodModel.findOne({ where: { companyId, id: input.periodId }, transaction });
    if (!period) throw new NotFoundError('Período salarial');
    const runs = await PayrollRunModel.findAll({
      where: { companyId, periodId: period.id, runType: { [Op.ne]: 'SIMULATION' },
        status: { [Op.notIn]: ['ANNULLED', 'CANCELLED', 'REJECTED'] }, ...(input.runIds && { id: input.runIds }) },
      order: [['sequence', 'ASC']], transaction,
    });
    if (!runs.length || (input.runIds && input.runIds.length !== runs.length) || runs.some(run => !ready.has(run.status)))
      throw new ConflictError('Seleccione processamentos calculados, aprovados ou fechados do mesmo período.');
    const runIds = runs.map(run => run.id);
    const where = { companyId, runId: runIds };
    const [results, items, issues, closings, company] = await Promise.all([
      PayrollEmployeeResultModel.findAll({ where, order: [['employeeId', 'ASC']], transaction }),
      PayrollItem.findAll({ where, transaction }),
      PayrollIssue.count({ where: { ...where, status: 'OPEN' }, transaction }),
      PayrollClosing.findAll({ where: { ...where, status: 'CLOSED' }, transaction }),
      CompanyModel.findByPk(companyId, { attributes: ['bankDetails'], transaction }),
    ]);
    if (issues) throw new ConflictError('Existem pendências nos processamentos seleccionados.');
    const entries = runs.flatMap(run => {
      const selected = results.filter(row => row.get('runId') === run.id);
      const completed = items.filter(item => item.runId === run.id);
      const frozen = closings.find(row => row.runId === run.id)?.data.results;
      if (!run.employeeIds.length || selected.length !== run.employeeIds.length || completed.length !== run.employeeIds.length ||
          !run.employeeIds.every(id => selected.some(row => row.get('employeeId') === id) &&
            completed.some(item => item.status === 'COMPLETED' && item.employeeId === id)) ||
          (run.status === 'CLOSED' && (!Array.isArray(frozen) || frozen.length !== selected.length)))
        throw new ConflictError(`O processamento ${run.id} está incompleto.`);
      return selected.map(result => {
        const snapshot = result.get('calculationSnapshot');
        const employeeId = result.get('employeeId');
        let calculation: ReturnType<typeof validateCalculation>;
        try {
          calculation = validateCalculation(snapshot);
        } catch {
          throw new ConflictError(`O resultado salarial do trabalhador ${employeeId} não reconcilia.`);
        }
        if (calculation.employeeId !== employeeId || calculation.currency !== 'AOA' || result.get('currency') !== 'AOA' || calculation.simulation ||
            amounts.some(field => signedCents(String(result.get(field))) !== signedCents(calculation[field])))
          throw new ConflictError(`O resultado salarial do trabalhador ${employeeId} não reconcilia.`);
        if (run.status === 'CLOSED') {
          const evidence = (frozen as Array<Record<string, unknown>>).find(row => row.id === result.get('id'));
          if (!evidence || Number(evidence.companyId) !== companyId || evidence.runId !== run.id ||
              evidence.employeeId !== employeeId || !evidence.calculationSnapshot || hash(evidence.calculationSnapshot) !== hash(snapshot) ||
              amounts.some(field => signedCents(String(evidence[field])) !== signedCents(calculation[field])))
            throw new ConflictError(`O fecho do trabalhador ${employeeId} não reconcilia.`);
        }
        return { run, result };
      });
    });
    const workers = consolidateBaiBalances(await payments.exportBalances(companyId, entries, transaction, { requireCompleteEvidence: true }));
    if (!workers.length) throw new ConflictError('O período seleccionado não tem saldos positivos a exportar.');
    const employees = { companyId, employeeId: workers.map(worker => worker.employeeId) };
    const [people, banks] = await Promise.all([
      EmployeeModel.findAll({ where: { companyId, id: employees.employeeId }, transaction }),
      EmployeeBankAccountModel.findAll({ where: employees, transaction }),
    ]);
    const accounts = new Map(banks.map(bank => [bank.employeeId, bank]));
    const current = new Map(people.map(person => {
      const bank = accounts.get(person.id);
      return [person.id, { name: [person.firstName, person.lastName].map(name => name.trim()).filter(Boolean).join(' '),
        accountName: bank?.accountName, iban: bank?.iban, email: person.email }];
    }));
    return {
      ...terms, nib: baiDebitNib(company?.bankDetails ?? null),
      beneficiaries: prepareBaiBeneficiaries(workers, current, terms.reference),
    };
  });
  return { buffer: await renderBaiWorkbook(prepared), count: prepared.beneficiaries.length };
}
