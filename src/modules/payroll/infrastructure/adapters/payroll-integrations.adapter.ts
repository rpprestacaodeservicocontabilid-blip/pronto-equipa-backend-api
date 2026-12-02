import { Op, QueryTypes, Transaction } from 'sequelize';
import { z } from 'zod';
import { sequelize } from '../../../../infra/database';
import { AppError, ConflictError, ValidationError } from '../../../../shared/errors/app.error';
import { RecordStoreContext } from '../../../../shared/application/ports/record-store.port';
import { resolveRecordTransaction } from '../../../../shared/infrastructure/persistence/sequelize-record-store';
import {
  PayrollCalculatorPort,
  PayrollInputSnapshot,
} from '../../application/ports/payroll-calculator.port';
import {
  PayrollLegalRulesPort,
  PayrollSourceReaderPort,
} from '../../application/ports/payroll-integrations.port';
import { hash, validateCalculation } from '../../domain/payroll-result';
import { EmployeeModel } from '../../../employees/infrastructure/persistence/models/employee.model';
import { EmployeeProfileSectionModel } from '../../../employees/infrastructure/persistence/models/employee-administration.model';
import { CompanyModel } from '../../../tenancy/infrastructure/persistence/models/company.model';
import { fiscalText, irtWorkLocation } from '../../domain/monthly-payroll-export';
import { EmployeeProfessionalHistoryModel } from '../../../employees/infrastructure/persistence/models/employee-professional-history.model';
import { EmployeeStatusHistoryModel } from '../../../employees/infrastructure/persistence/models/employee-status-history.model';
import { readProfessionalHistory } from '../../../employees/infrastructure/persistence/repositories/sequelize-employee.repository';
import { EmploymentContractModel } from '../../../contracts/infrastructure/persistence/models/employment-contract.model';
import { SequelizeSalaryStructureRepository } from '../../../salary-structure/infrastructure/persistence/repositories/sequelize-salary-structure.repository';
import { EmployeeSalaryAssignmentModel } from '../../../salary-structure/infrastructure/persistence/models/salary-structure.models';
import { RecurringAllowanceModel } from '../../../salary-structure/infrastructure/persistence/models/recurring-allowance.model';
import { allowanceCents, allowanceMoney, canonicalAllowance } from '../../../salary-structure/domain/recurring-allowance';
import { civilDate, isBaseSalary, PayrollSalaryPreparation } from '../../domain/payroll-preparation';
import { AttendanceEntityModel } from '../../../attendance/infrastructure/persistence/models/attendance-entity.model';
import { lockAbsenceSchedule, readMonthlyAbsencePlan, withAbsenceTenant } from '../../../attendance/infrastructure/persistence/repositories/sequelize-absence.repository';
import { LeaveRequestModel } from '../../../leave/infrastructure/persistence/models/leave-request.model';
import { EmployeeLoanModel } from '../../../loans/infrastructure/persistence/models/employee-loan.model';
import { LoanInstallmentModel } from '../../../loans/infrastructure/persistence/models/loan-installment.model';
import { LoanLedgerEntryModel } from '../../../loans/infrastructure/persistence/models/loan-ledger-entry.model';
import { LoanDeductionModel } from '../../../loans/infrastructure/persistence/models/loan-deduction.model';
import { SequelizeLoansRepository } from '../../../loans/infrastructure/persistence/repositories/sequelize-loans.repository';
import { PayrollPeriod } from '../../domain/payroll';
import { AO_2026_ENGINE, payrollRegimes } from '../../../payroll-engine/domain/rules/ao-2026';
import { assertAdministrativeEligibility } from '../../../legal-rules/infrastructure/persistence/sequelize-administrative-parameters';

// URLs and credentials are operator configuration; no URL comes from a tenant request.
async function request(url: string | undefined, path: string, body: unknown): Promise<unknown> {
  if (!url)
    throw new AppError(
      'Payroll integration is not configured.',
      503,
      'PAYROLL_INTEGRATION_UNAVAILABLE',
    );
  const base = new URL(url);
  base.pathname = `${base.pathname.replace(/\/+$/, '')}/`;
  base.search = '';
  base.hash = '';
  const endpoint = new URL(path.replace(/^\/+/, ''), base);
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(process.env.PAYROLL_INTEGRATION_TOKEN
        ? { Authorization: `Bearer ${process.env.PAYROLL_INTEGRATION_TOKEN}` }
        : {}),
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30000),
  });
  if (!response.ok)
    throw new AppError(
      'Payroll integration request failed.',
      503,
      'PAYROLL_INTEGRATION_UNAVAILABLE',
    );
  return response.json();
}
export class HttpPayrollCalculator implements PayrollCalculatorPort {
  async calculate(input: PayrollInputSnapshot) {
    return validateCalculation(await request(process.env.PAYROLL_ENGINE_URL, '/calculate', input));
  }
}
export class HttpPayrollLegalRules implements PayrollLegalRulesPort {
  async resolve(companyId: number, startDate: string, endDate: string) {
    return z
      .object({
        version: z.string().min(1),
        ruleSetId: z.string().min(1).optional(),
        sourceReference: z.string().min(1).optional(),
        integrityHash: z.string().min(1).optional(),
        status: z.literal('PUBLISHED'),
        effectiveFrom: z.string(),
        effectiveTo: z.string().nullable(),
        rules: z.record(z.string(), z.unknown()),
      })
      .refine(
        (value) =>
          value.effectiveFrom <= startDate &&
          (value.effectiveTo === null || value.effectiveTo >= endDate),
        'Published rules must cover the calculation period.',
      )
      .parse(
        await request(process.env.PAYROLL_LEGAL_RULES_URL, '/resolve', {
          companyId,
          startDate,
          endDate,
        }),
      );
  }
}
export class SequelizePayrollSourceReader implements PayrollSourceReaderPort {
  constructor(private readonly legal: PayrollLegalRulesPort, private readonly requireMonthlyProfile = false) {}

  async lockAbsenceInputs(companyId: number, context: RecordStoreContext) {
    await lockAbsenceSchedule(companyId, resolveRecordTransaction(context)!);
  }

  async assertAbsencePlanCurrent(snapshot: PayrollInputSnapshot, context?: RecordStoreContext) {
    const { companyId, employeeId, period, data } = snapshot;
    const read = (transaction: import('sequelize').Transaction) =>
      readMonthlyAbsencePlan(companyId, employeeId, period.startDate, period.endDate, transaction);
    const current = context ? await read(resolveRecordTransaction(context)!) : await withAbsenceTenant(companyId, read);
    const saved = data.absencePlan as { signature?: string } | undefined;
    if (saved ? saved.signature !== current.signature : current.records.length)
      throw new ConflictError('O plano de faltas mudou após a validação. É necessária reconciliação.');
  }
  async prepareSalary(
    companyId: number,
    employeeId: string,
    startDate: string,
    endDate: string,
    allowIncomplete = false,
    monthly = false,
    context?: Transaction,
  ): Promise<PayrollSalaryPreparation> {
    if (monthly && !PayrollPeriod.isFullMonth(startDate, endDate))
      throw new ValidationError('O cálculo mensal automático exige um mês civil completo.');
    const periodStart = `${startDate.slice(0, 7)}-01`;
    const structures = new SequelizeSalaryStructureRepository();
    const loadHistory = async (transaction: Transaction) => {
      if (sequelize.getDialect() === 'postgres')
        await sequelize.query("SELECT set_config('app.current_tenant', :id, true)", {
          replacements: { id: String(companyId) },
          type: QueryTypes.SELECT,
          transaction,
        });
      const employee = await EmployeeModel.findOne({ where: { companyId, id: employeeId }, transaction,
        ...(context ? { lock: context.LOCK.UPDATE } : {}) });
      if (!employee) throw new ValidationError('Employee not found in company.');
      const contracts = await EmploymentContractModel.findAll({
        where: {
          companyId,
          employeeId,
          startDate: { [Op.lte]: endDate },
          [Op.or]: [{ endDate: null }, { endDate: { [Op.gte]: startDate } }],
          status: { [Op.in]: ['ACTIVE', 'TERMINATED', 'EXPIRED', 'SUSPENDED', 'RENEWED'] },
        },
        order: [['startDate', 'ASC']],
        transaction,
        ...(context ? { lock: context.LOCK.UPDATE } : {}),
      });
      const assignments = await EmployeeSalaryAssignmentModel.findAll({
        where: {
          companyId,
          employeeId,
          effectiveFrom: { [Op.lte]: endDate },
          [Op.or]: [{ effectiveTo: null }, { effectiveTo: { [Op.gte]: startDate } }],
          status: 'ACTIVE',
        },
        order: [['effectiveFrom', 'ASC']],
        transaction,
      });
      const previousContracts = contracts.some(contract => contract.previousContractId)
        ? await EmploymentContractModel.findAll({
            where: { companyId, employeeId, status: 'RENEWED' },
            attributes: ['id', 'previousContractId'], transaction,
          })
        : [];
      const allowances = await RecurringAllowanceModel.findAll({
        where: { companyId, employeeId, active: true }, order: [['code', 'ASC']], transaction,
        ...(context ? { lock: context.LOCK.UPDATE } : {}),
      });
      const interval = { [Op.gte]: new Date(Date.parse(`${periodStart}T00:00:00Z`) + 86400000),
        [Op.lt]: new Date(Date.parse(`${endDate}T00:00:00Z`) + 86400000) };
      const termsChanged = (allowIncomplete || monthly) &&
        (await EmployeeProfessionalHistoryModel.count({ where: { companyId, employeeId, effectiveFrom: interval }, transaction }) > 0 ||
          await EmployeeStatusHistoryModel.count({ where: { companyId, employeeId, effectiveAt: interval }, transaction }) > 0);
      return { employee, allowances, contracts, assignments, previousContracts, termsChanged,
        opening: await readProfessionalHistory(companyId, employeeId, periodStart, transaction) };
    };
    const history = await (context ? loadHistory(context) : sequelize.transaction(loadHistory));
    const admissionDate = civilDate(history.employee.admissionDate);
    const terminationDate = history.employee.terminationDate ? civilDate(history.employee.terminationDate) : null;
    const issues: string[] = [];
    if (monthly || allowIncomplete) {
      if (!admissionDate || admissionDate > periodStart) issues.push('A admissão deve ocorrer até ao primeiro dia do mês.');
      if (history.employee.status !== 'ACTIVE' || history.employee.archivedAt) issues.push('O trabalhador deve estar activo e não arquivado.');
      if (terminationDate && terminationDate < endDate) issues.push('A saída anterior ao último dia exige tratamento próprio.');
      if (history.termsChanged) issues.push('Uma alteração de situação ou termos dentro do mês exige segmentação.');
    }
    const openingSalary = history.opening.salary;
    // Legacy assignments are also versioned history. Resolve them at the opening date
    // so a change later in the period cannot replace its opening base.
    let legacyOpening = null;
    if (!openingSalary && !monthly && history.assignments.some(item => item.effectiveFrom <= periodStart)) {
      try {
        legacyOpening = await structures.resolveSnapshot(companyId, employeeId, periodStart, context);
      } catch (error) {
        if (!allowIncomplete || !(error instanceof AppError) || error.statusCode >= 500) throw error;
      }
    }
    const legacyBase = legacyOpening?.resolvedComponents.find(component => component.type === 'BASE_SALARY');
    const openingAmount = openingSalary?.baseSalary ?? legacyBase?.amount;
    const baseSalary = openingAmount == null ? null : allowanceMoney(allowanceCents(String(openingAmount)));
    if (baseSalary == null || allowanceCents(String(baseSalary)) <= 0n)
      issues.push('É necessária uma base salarial positiva com vigência no primeiro dia do mês.');
    if (!history.contracts.length || !history.opening.professional)
      issues.push('Falta contrato ou histórico profissional com vigência no período.');
    if (!allowIncomplete && issues.length) throw new ValidationError(issues.join(' '));
    const sourceReference = openingSalary
      ? `employee-professional-history:${openingSalary.id}`
      : legacyOpening ? `salary-snapshot:${legacyOpening.id}` : '';
    const baseComponent = {
      code: legacyBase?.code ?? 'BASE_SALARY',
      type: 'BASE_SALARY',
      currency: legacyBase?.currency ?? 'AOA',
      frequency: 'MONTHLY',
      amount: baseSalary == null ? '' : String(baseSalary),
      sourceReference,
    };
    const recurring = history.allowances.map(item => ({
      id: item.id, code: item.code, type: 'ALLOWANCE', frequency: 'MONTHLY', currency: 'AOA',
      amount: allowanceMoney(allowanceCents(String(item.amount))),
      sourceReference: `recurring-allowance:${item.id}:${item.version}:${startDate}`,
      ...(item.code === 'OTHER_SUBJECT' ? { evidence: `Classificação cadastrada na rubrica ${item.id}` } : {}),
    }));
    const nextDay = (value: string) => {
      const date = new Date(`${value}T00:00:00Z`);
      date.setUTCDate(date.getUTCDate() + 1);
      return date.toISOString().slice(0, 10);
    };
    const previousDay = (value: string) => {
      const date = new Date(`${value}T00:00:00Z`);
      date.setUTCDate(date.getUTCDate() - 1);
      return date.toISOString().slice(0, 10);
    };
    const boundaries = new Set([startDate, nextDay(endDate)]);
    for (const contract of history.contracts) {
      if (contract.startDate > startDate) boundaries.add(contract.startDate);
      if (contract.endDate && contract.endDate < endDate) boundaries.add(nextDay(contract.endDate));
    }
    for (const assignment of history.assignments) {
      if (assignment.effectiveFrom > startDate) boundaries.add(assignment.effectiveFrom);
      if (assignment.effectiveTo && assignment.effectiveTo < endDate)
        boundaries.add(nextDay(assignment.effectiveTo));
    }
    const dates = [...boundaries].sort();
    const segments: PayrollSalaryPreparation['segments'] = [];
    const predecessors = new Map(history.previousContracts.map(row => [row.id, row.previousContractId]));
    for (let index = 0; index < dates.length - 1; index++) {
      const from = dates[index],
        to = previousDay(dates[index + 1]);
      const contracts = history.contracts.filter(
        (contract) => contract.startDate <= from && (!contract.endDate || contract.endDate >= to),
      );
      if (!contracts.length) continue; // Admission, termination and employment gaps are explicit segments, not full-month salary.
      const contract = contracts[0];
      const eligibleContracts = new Set([contract.id]);
      let predecessor = contract.previousContractId;
      while (predecessor && predecessors.has(predecessor) && !eligibleContracts.has(predecessor)) {
        eligibleContracts.add(predecessor);
        predecessor = predecessors.get(predecessor) ?? null;
      }
      const assignments = history.assignments.filter(
        (assignment) =>
          eligibleContracts.has(assignment.contractId) &&
          assignment.effectiveFrom <= from &&
          (!assignment.effectiveTo || assignment.effectiveTo >= to),
      );
      if (contracts.length !== 1 || assignments.length > 1 || (!assignments.length && !openingSalary)) {
        const message = 'Há contrato ou estrutura salarial ambígua ou em falta no período.';
        if (!allowIncomplete) throw new ValidationError(message);
        issues.push(message);
        continue;
      }
      const salary = assignments.length
        ? await structures.resolveSnapshot(companyId, employeeId, from, context) : null;
      if (salary && salary.assignmentId !== assignments[0].id) {
        const message = 'A estrutura salarial não corresponde ao contrato em vigor.';
        if (!allowIncomplete) throw new ValidationError(message);
        issues.push(message);
        continue;
      }
      const existing = salary?.resolvedComponents.filter(component => component.type !== 'BASE_SALARY') ?? [];
      const existingCodes = new Set(existing.map(component => canonicalAllowance(String(component.code))));
      if (history.allowances.some(item => existingCodes.has(item.code))) {
        const message = 'Uma rubrica está na estrutura salarial e nos subsídios recorrentes da ficha.';
        if (!allowIncomplete) throw new ConflictError(message);
        issues.push(message);
      }
      segments.push({
        startDate: from,
        endDate: to,
        contract: { ...contract.toJSON() },
        salary: {
          ...salary?.toJSON(),
          id: salary?.id ?? sourceReference,
          resolvedComponents: [
            ...(baseSalary == null ? [] : [baseComponent]),
            ...existing,
            ...recurring.filter(item => !existingCodes.has(item.code))
              .map(item => ({ ...item, sourceReference: `${item.sourceReference}:${from}` })),
          ],
        },
      });
    }
    if (!segments.length || ((monthly || allowIncomplete) &&
        (segments.length !== 1 || segments[0].startDate !== startDate || segments[0].endDate !== endDate ||
          !['ACTIVE', 'RENEWED'].includes(String(segments[0].contract.status)) || segments[0].contract.currency !== 'AOA')))
      issues.push('O contrato e a estrutura salarial devem abranger todo o mês sem segmentação.');
    if (!allowIncomplete && issues.length) throw new ValidationError(issues.join(' '));
    if (!segments.length)
      segments.push({ startDate, endDate, contract: {}, salary: {
        id: sourceReference, resolvedComponents: [...(baseSalary == null ? [] : [baseComponent]), ...recurring],
      } });
    return {
      employeeId,
      employee: { admissionDate, terminationDate },
      professionalHistory: { ...history.opening.professional?.toJSON() },
      ...(issues.length ? { issues: [...new Set(issues)] } : {}),
      salaryHistory: {
        periodStart, professionalHistoryId: history.opening.professional?.id ?? null,
        salaryHistoryId: openingSalary?.id ?? null, legacySalarySnapshotId: legacyOpening?.id ?? null,
        baseSalary: baseSalary == null ? '' : String(baseSalary), sourceReference,
      },
      segments,
      salarySnapshotId: segments.map(segment => String(segment.salary.id)).join(','),
      contractSnapshotId: history.contracts.map(contract => `${contract.id}:${contract.version}`).join(','),
    };
  }

  async read(companyId: number, payrollRunId: string, employeeId: string, startDate: string, endDate: string,
    prepared?: PayrollSalaryPreparation, monthly = false) {
    const legal = await this.legal.resolve(companyId, startDate, endDate);
    if (this.requireMonthlyProfile && (legal.status !== 'PUBLISHED' || legal.rules.payrollProfile !== AO_2026_ENGINE ||
        !legal.integrityHash || !startDate.startsWith('2026-') || !PayrollPeriod.isFullMonth(startDate, endDate)))
      throw new ValidationError('Publique e valide as regras de IRT e INSS da competência mensal de 2026.');
    const latest = monthly || !prepared ? await this.prepareSalary(companyId, employeeId, startDate, endDate, false, monthly) : null;
    const salary = prepared ?? latest!;
    if (monthly && prepared && latest) this.assertSameSalary(prepared, latest);
    const regime = (salary.segments[0]?.contract.terms as { payrollRegime?: unknown } | undefined)?.payrollRegime ?? 'GENERAL';
    if (this.requireMonthlyProfile && (!payrollRegimes.some(value => value === regime) || regime === 'SPECIAL'))
      throw new ValidationError('O regime contributivo especial ou desconhecido exige tratamento próprio.');
    const data = await sequelize.transaction(async (transaction) => {
      if (sequelize.getDialect() === 'postgres')
        await sequelize.query("SELECT set_config('app.current_tenant', :id, true)", {
          replacements: { id: String(companyId) },
          type: QueryTypes.SELECT,
          transaction,
        });
      const administrativeValidation = this.requireMonthlyProfile && monthly
        ? await assertAdministrativeEligibility(companyId, startDate, endDate, transaction) : null;
      const employee = await EmployeeModel.findOne({
        where: { companyId, id: employeeId },
        transaction,
      });
      if (!employee) throw new ValidationError('Employee not found in company.');
      const fiscal = monthly ? await EmployeeProfileSectionModel.findOne({
        where: { companyId, employeeId, section: 'tax' }, transaction,
      }) : null;
      const company = monthly ? await CompanyModel.findByPk(companyId, { transaction }) : null;
      const tax = fiscal?.content as { nif?: string; socialSecurityNumber?: string } | undefined;
      const attendancePeriod = await AttendanceEntityModel.findOne({
        where: {
          companyId,
          type: 'PERIOD',
          status: 'CLOSED',
          periodStart: { [Op.lte]: startDate },
          periodEnd: { [Op.gte]: endDate },
        },
        transaction,
      });
      const attendance = attendancePeriod
        ? await AttendanceEntityModel.findOne({
            where: { companyId, type: 'SNAPSHOT', parentId: attendancePeriod.id },
            order: [['createdAt', 'DESC']],
            transaction,
          })
        : null;
      if (!attendance) throw new ValidationError('A closed attendance snapshot is required.');
      const leave = await LeaveRequestModel.findAll({
        where: {
          companyId,
          employeeId,
          startDate: { [Op.lte]: endDate },
          endDate: { [Op.gte]: startDate },
          status: { [Op.in]: ['APPROVED', 'IN_PROGRESS', 'COMPLETED'] },
        },
        transaction,
      });
      const loans = await EmployeeLoanModel.findAll({
        where: { companyId, employeeId, status: 'ACTIVE' },
        transaction,
      });
      const installments = loans.length
        ? await LoanInstallmentModel.findAll({
            where: {
              companyId,
              loanId: { [Op.in]: loans.map((loan) => loan.id) },
              dueDate: { [Op.between]: [startDate, endDate] },
              status: { [Op.in]: ['PENDING', 'PARTIALLY_PAID'] },
            },
            transaction,
          })
        : [];
      const days = Array.isArray(attendance.data.days)
        ? attendance.data.days.filter(
            (day: Record<string, unknown>) =>
              day.employeeId === employeeId &&
              String(day.workDate) >= startDate &&
              String(day.workDate) <= endDate,
          )
        : [];
      const absencePlan = await readMonthlyAbsencePlan(companyId, employeeId, startDate, endDate, transaction);
      if (days.some((day: Record<string, unknown>) => day.status === 'ABSENT' &&
        !absencePlan.records.some(record => record.startDate <= String(day.workDate) && record.endDate >= String(day.workDate))))
        throw new ConflictError('A assiduidade contém faltas sem registo e conferência salarial.');
      const loanIds = loans.map((loan) => loan.id);
      const ledger = loanIds.length
        ? await LoanLedgerEntryModel.findAll({
            where: { companyId, loanId: { [Op.in]: loanIds } },
            transaction,
          })
        : [];
      const deductions = loanIds.length
        ? await LoanDeductionModel.findAll({
            where: {
              companyId,
              loanId: { [Op.in]: loanIds },
              status: 'REQUESTED',
              [Op.or]: [{ payrollRunId: null }, { payrollRunId }],
            },
            transaction,
          })
        : [];
      const automaticLoanDeductions = await new SequelizeLoansRepository().payrollMovements(
        companyId, employeeId, startDate.slice(0, 7), transaction,
      );
      if ((loanIds.length || automaticLoanDeductions.length) && startDate.slice(0, 7) !== endDate.slice(0, 7))
        throw new ValidationError('Os descontos de empréstimos exigem um processamento de uma competência mensal.');
      return {
        employee: { ...employee.toJSON(), ...salary.employee },
        ...(monthly ? { fiscalIdentity: {
          companyNif: fiscalText(company?.nif).toUpperCase(), nif: fiscalText(tax?.nif).toUpperCase(),
          inss: fiscalText(tax?.socialSecurityNumber),
          ...irtWorkLocation(salary.segments[0]?.contract.terms, company?.profile),
        } } : {}),
        ...(administrativeValidation && { administrativeValidation }),
        professionalHistory: salary.professionalHistory,
        salaryHistory: salary.salaryHistory,
        baseReference: salary.salaryHistory.sourceReference,
        payrollRegime: regime,
        segments: salary.segments,
        attendance: { id: attendance.id, version: attendance.version, days },
        absencePlan,
        leave: leave.map((row) => row.toJSON()),
        loans: loans.map((row) => row.toJSON()),
        installments: installments.map((row) => row.toJSON()),
        loanLedger: ledger.map((row) => row.toJSON()),
        loanDeductions: deductions.map((row) => row.toJSON()),
        automaticLoanDeductions,
        legalRules: {
          ...legal.rules,
          ruleSetId: legal.ruleSetId ?? String(legal.rules.ruleSetId ?? legal.version),
          version: legal.version,
          status: legal.status,
          jurisdiction: 'AO',
          effectiveFrom: legal.effectiveFrom,
          effectiveTo: legal.effectiveTo,
          sourceReference: legal.sourceReference ?? String(legal.rules.sourceReference ?? ''),
          ...(legal.integrityHash ? { integrityHash: legal.integrityHash } : {}),
        },
      };
    });
    return {
      companyId,
      payrollRunId,
      employeeId,
      period: { startDate, endDate },
      salarySnapshotId: salary.salarySnapshotId,
      contractSnapshotId: salary.contractSnapshotId,
      legalRuleSetVersion: legal.version,
      data,
    };
  }

  async assertMonthlySalaryCurrent(snapshot: PayrollInputSnapshot, context?: RecordStoreContext) {
    if (!Array.isArray(snapshot.data.monthClosingRunIds)) return;
    const { companyId, employeeId, period, salarySnapshotId, contractSnapshotId } = snapshot;
    const salaryHistory = snapshot.data.salaryHistory as PayrollSalaryPreparation['salaryHistory'];
    const latest = await this.prepareSalary(companyId, employeeId, period.startDate, period.endDate, false, true,
      resolveRecordTransaction(context));
    this.assertSameSalary({ salaryHistory, salarySnapshotId, contractSnapshotId }, latest);
    const components = (segments: PayrollSalaryPreparation['segments']) =>
      hash(JSON.parse(JSON.stringify(segments.map(segment => segment.salary.resolvedComponents))));
    if (!snapshot.data.monthlyOpening && components(latest.segments) !==
        components(snapshot.data.segments as PayrollSalaryPreparation['segments']))
      throw new ConflictError('As rubricas da ficha mudaram. Actualize a preparação salarial.');
  }

  async assertLegalRulesCurrent(snapshot: PayrollInputSnapshot, context?: RecordStoreContext) {
    if (!this.requireMonthlyProfile) return;
    const current = await this.legal.resolve(snapshot.companyId, snapshot.period.startDate, snapshot.period.endDate);
    const frozen = snapshot.data.legalRules as { integrityHash?: string; payrollProfile?: string } | undefined;
    if (current.status !== 'PUBLISHED' || current.rules.payrollProfile !== AO_2026_ENGINE ||
        frozen?.payrollProfile !== AO_2026_ENGINE || !current.integrityHash ||
        current.integrityHash !== frozen.integrityHash || current.version !== snapshot.legalRuleSetVersion)
      throw new ConflictError('As regras de IRT e INSS mudaram ou deixaram de estar publicadas. Revalide a folha.');
    if (context || snapshot.data.fiscalIdentity || snapshot.data.administrativeValidation) {
      const check = (transaction: Transaction) => assertAdministrativeEligibility(
        snapshot.companyId, snapshot.period.startDate, snapshot.period.endDate, transaction,
      );
      if (context) await check(resolveRecordTransaction(context)!);
      else await withAbsenceTenant(snapshot.companyId, check);
    }
  }

  private assertSameSalary(saved: Pick<PayrollSalaryPreparation, 'salaryHistory' | 'salarySnapshotId' | 'contractSnapshotId'>,
    latest: PayrollSalaryPreparation) {
    if (!saved.salaryHistory ||
        allowanceCents(saved.salaryHistory.baseSalary || '0') !== allowanceCents(latest.salaryHistory.baseSalary) ||
        saved.salaryHistory.sourceReference !== latest.salaryHistory.sourceReference ||
        saved.salaryHistory.professionalHistoryId !== latest.salaryHistory.professionalHistoryId ||
        saved.contractSnapshotId !== latest.contractSnapshotId || saved.salarySnapshotId !== latest.salarySnapshotId)
      throw new ConflictError('A memória salarial mudou. Actualize a preparação antes de voltar a calcular.');
  }
}
