import { SequelizePayrollPersistence } from '../../modules/payroll/infrastructure/persistence/repositories/sequelize-payroll-persistence';
import { resolveRecordTransaction } from '../../shared/infrastructure/persistence/sequelize-record-store';
import { reservePayrollLoanDeductions, settlePayrollLoansInTransaction } from '../../modules/payroll/infrastructure/adapters/payroll-loans.adapter';
import { payrollPdf, payrollXlsx } from '../../modules/payroll/infrastructure/payroll-export';
import { randomUUID } from 'crypto';
import express from 'express';
import request from 'supertest';
import { ENV } from '../../config/env';
import { sequelize } from '../../infra/database';
import { resetTestDatabase } from '../support/database';
import { CompanyModel } from '../../modules/tenancy/infrastructure/persistence/models/company.model';
import { EmployeeModel } from '../../modules/employees/infrastructure/persistence/models/employee.model';
import { EmployeeProfileSectionModel } from '../../modules/employees/infrastructure/persistence/models/employee-administration.model';
import { EmployeeProfessionalHistoryModel } from '../../modules/employees/infrastructure/persistence/models/employee-professional-history.model';
import { EmploymentContractModel } from '../../modules/contracts/infrastructure/persistence/models/employment-contract.model';
import { AttendanceEntityModel } from '../../modules/attendance/infrastructure/persistence/models/attendance-entity.model';
import { SequelizePayrollSourceReader } from '../../modules/payroll/infrastructure/adapters/payroll-integrations.adapter';
import { PayrollWorkflowService } from '../../modules/payroll/application/use-cases/payroll-workflow.service';
import { PayrollCalculatorPort } from '../../modules/payroll/application/ports/payroll-calculator.port';
import { PayrollSourceReaderPort } from '../../modules/payroll/application/ports/payroll-integrations.port';
import {
  PayrollItem,
  PayrollClosing,
  PayrollInstruction,
  PayrollAdjustment,
  PayrollApproval,
} from '../../modules/payroll/infrastructure/persistence/models/payroll-workflow.models';
import {
  PayrollEmployeeResultModel,
  PayrollInputSnapshotModel,
  PayrollOutboxModel,
  PayrollRunModel,
} from '../../modules/payroll/infrastructure/persistence/models/payroll.models';
import { AO_2026_ENGINE, ao2026Definition } from '../../modules/payroll-engine/domain/rules/ao-2026';
import { PayrollCalculationService } from '../../modules/payroll-engine/domain/services/payroll-calculation.service';
import { hash } from '../../modules/payroll/domain/payroll-result';
import { createPayrollModule } from '../../modules/payroll/payroll.module';
import { PayrollCalculatorAdapter } from '../../modules/payroll-engine/infrastructure/adapters/payroll-calculator.adapter';
import type { PayrollSalaryPreparation } from '../../modules/payroll/domain/payroll-preparation';

jest.setTimeout(90000);
describe('Payroll workflow with deterministic integration fixtures', () => {
  let companyId: number, foreignId: number, employeeId: string;
  let service: PayrollWorkflowService;
  let fail = false;
  let failedEmployee: string | undefined;
  let absenceSignature: string | undefined;
  const sources: PayrollSourceReaderPort = {
    read: async (companyId, payrollRunId, employeeId, startDate, endDate) => ({
      companyId,
      payrollRunId,
      employeeId,
      period: { startDate, endDate },
      salarySnapshotId: 'salary-v1',
      contractSnapshotId: 'contract-v1',
      legalRuleSetVersion: 'fixture-legal-v1',
      data: { currency: 'AOA', recordedAt: new Date('2026-01-01T08:00:00Z'),
        ...(absenceSignature ? { absencePlan: { month: startDate.slice(0, 7), records: ['fixture'],
          minutes: 480, signature: absenceSignature } } : {}) },
    }),
  };
  const calculator: PayrollCalculatorPort = {
    calculate: async (input) => {
      if (fail || input.employeeId === failedEmployee) throw new Error('Integration unavailable');
      return {
        employeeId: input.employeeId,
        grossAmount: '100.00',
        deductionsAmount: '10.00',
        netAmount: '90.00',
        employerCostsAmount: '5.00',
        currency: 'AOA',
        engineVersion: 'fixture-v1',
        legalRuleSetVersion: input.legalRuleSetVersion,
        calculationTraceId: 'trace-1',
        ...(input.data.absencePlan ? {
          calculationTrace: { steps: [{ code: 'ABSENCE_BASE', amount: '10.00' }] },
        } : {}),
        lines: [
          { code: 'BASE', type: 'EARNING', amount: '100.00', sourceReference: 'contract-v1' },
          {
            code: 'DEDUCTION',
            type: 'DEDUCTION',
            amount: '10.00',
            sourceReference: 'fixture-legal-v1',
          },
          {
            code: 'EMPLOYER',
            type: 'EMPLOYER_COST',
            amount: '5.00',
            sourceReference: 'fixture-legal-v1',
          },
        ],
      };
    },
  };
  beforeAll(async () => {
    if (ENV.NODE_ENV !== 'test' || sequelize.getDialect() !== 'sqlite')
      throw new Error('Tests require isolated SQLite test configuration');
    await resetTestDatabase();
    await EmployeeProfileSectionModel.sync();
    companyId = (
      await CompanyModel.create({
        name: 'Payroll',
        slug: 'payroll-test',
        status: 'ACTIVE',
        timezone: 'Africa/Luanda',
        locale: 'pt-AO',
      })
    ).id;
    foreignId = (
      await CompanyModel.create({
        name: 'Foreign',
        slug: 'foreign-payroll-test',
        status: 'ACTIVE',
        timezone: 'Africa/Luanda',
        locale: 'pt-AO',
      })
    ).id;
    employeeId = randomUUID();
    await EmployeeModel.create({
      id: employeeId,
      companyId,
      employeeNumber: 'PAY-001',
      firstName: 'Ana',
      lastName: 'Manuel',
      dateOfBirth: null,
      nationality: null,
      email: null,
      phone: null,
      admissionDate: new Date('2026-01-01'),
      departmentId: null,
      jobTitle: null,
      jobCategory: null,
      status: 'ACTIVE',
      terminationDate: null,
      terminationReason: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    service = new PayrollWorkflowService(
      sources,
      calculator,
      new SequelizePayrollPersistence(),
      {
        reserve: (companyId, runId, snapshot, result, context, simulation) =>
          reservePayrollLoanDeductions(
            companyId,
            runId,
            snapshot,
            result,
            resolveRecordTransaction(context)!,
            simulation,
          ),
      },
      { pdf: payrollPdf, xlsx: payrollXlsx },
    );
  });
  async function draft(month: string) {
    const period = await service.createPeriod(companyId, 10, {
      startDate: `2026-${month}-01`,
      endDate: `2026-${month}-28`,
      paymentDate: `2026-${month}-28`,
    });
    await service.changePeriod(companyId, 10, period.id, 1, 'open');
    return service.createRun(companyId, 10, {
      periodId: period.id,
      runType: 'REGULAR',
      executionScope: 'INDIVIDUAL',
      employeeIds: [employeeId],
      idempotencyKey: `month-${month}`,
    });
  }
  test('prepares a single monthly execution, clears approvals and calculates only the complement', async () => {
    const tenant = (await CompanyModel.create({ name: 'Monthly payroll', slug: 'payroll-monthly-test',
      status: 'ACTIVE', timezone: 'Africa/Luanda', locale: 'pt-AO' })).id;
    const person = randomUUID();
    const late = randomUUID();
    const archived = randomUUID();
    for (const [id, admissionDate, archivedAt] of [
      [person, '2026-01-01', null], [late, '2026-12-15', null], [archived, '2026-01-01', new Date()],
    ] as const)
      await EmployeeModel.create({ id, companyId: tenant, employeeNumber: id, firstName: 'Ana',
        lastName: 'Teste', admissionDate: new Date(admissionDate), archivedAt });
    await EmploymentContractModel.create({ id: randomUUID(), companyId: tenant, employeeId: person,
      contractNumber: 'MONTHLY-001', typeCode: 'PERMANENT', status: 'ACTIVE', startDate: '2026-01-01',
      currency: 'AOA', salaryAmount: '120000.00', terms: {}, version: 1, previousContractId: null,
      endDate: null, legalRuleVersionId: null });
    const salaryHistory = await EmployeeProfessionalHistoryModel.create({
      companyId: tenant, employeeId: person, effectiveFrom: new Date('2026-01-01'), baseSalary: '120000.00',
      departmentId: null, jobTitle: null, jobCategory: null, createdAt: new Date(),
    });
    const professionalHistory = await EmployeeProfessionalHistoryModel.create({
      companyId: tenant, employeeId: person, effectiveFrom: new Date('2026-11-01'), baseSalary: null,
      departmentId: null, jobTitle: 'New function', jobCategory: null, createdAt: new Date(),
    });
    await EmployeeProfessionalHistoryModel.create({
      companyId: tenant, employeeId: person, effectiveFrom: new Date('2027-01-01'), baseSalary: '999999.00',
      departmentId: null, jobTitle: 'Future function', jobCategory: null, createdAt: new Date(),
    });
    const attendanceId = randomUUID();
    await AttendanceEntityModel.create({ id: attendanceId, companyId: tenant, type: 'PERIOD',
      periodStart: '2026-11-01', periodEnd: '2026-11-30', status: 'CLOSED', version: 1, data: {} });
    await AttendanceEntityModel.create({ id: randomUUID(), companyId: tenant, type: 'SNAPSHOT',
      parentId: attendanceId, status: 'CLOSED', version: 1, data: { days: [] } });
    const monthly = new PayrollWorkflowService(new SequelizePayrollSourceReader({
      resolve: async () => ({
        ruleSetId: 'monthly-test', version: 'monthly-v1', status: 'PUBLISHED', effectiveFrom: '2026-01-01',
        sourceReference: 'monthly-test', rules: {
          roundingPolicy: { mode: 'HALF_UP', scale: 2 }, laborRules: { prorationBasis: 'FIXED_PERIOD_DAYS', fixedPeriodDays: 26 },
          socialSecurityRules: { employeeRate: '0', employerRate: '0' },
          incomeTaxRules: { calculation: 'PROGRESSIVE',
            brackets: [{ from: '0', to: '100000', rate: '0' }, { from: '100000', rate: '0.10' }] },
          deductionRules: { protectedNetAmount: '0' },
        },
      }),
    }), new PayrollCalculatorAdapter(), new SequelizePayrollPersistence(), {
      reserve: (company, run, snapshot, result, context, simulation) =>
        reservePayrollLoanDeductions(company, run, snapshot, result, resolveRecordTransaction(context)!, simulation),
      settle: (company, run, actor, snapshot, result, context) =>
        settlePayrollLoansInTransaction(company, run, actor, snapshot, result, resolveRecordTransaction(context)!),
    }, { pdf: payrollPdf, xlsx: payrollXlsx });
    const createPeriod = async (month: string, end: string) => {
      const period = await monthly.createPeriod(tenant, 10, {
        startDate: `2026-${month}-01`, endDate: `2026-${month}-${end}`, paymentDate: `2026-${month}-${end}`,
      });
      return monthly.changePeriod(tenant, 10, period.id, 1, 'open');
    };
    const approve = async (id: string, version: number) => {
      const validated = await monthly.validate(tenant, 10, id, version);
      expect(validated.issues).toEqual([]);
      await monthly.start(tenant, 10, id, validated.run.version);
      const item = await PayrollItem.findOne({ where: { companyId: tenant, runId: id } });
      await monthly.processItem(tenant, item!.id);
      const result = await monthly.get(tenant, 'runs', id);
      expect(result.status).toBe('READY_FOR_REVIEW');
      const sent = await monthly.transition(tenant, 10, id, result.version, 'submit');
      return monthly.transition(tenant, 20, id, sent.version, 'approve');
    };
    await expect(monthly.createYear(tenant, 10, 2100)).resolves.toMatchObject({ companyId: tenant, year: 2100 });
    expect(await monthly.createYear(tenant, 10, 2100)).toEqual((await monthly.listYears(tenant))[0]);
    expect(() => monthly.createYear(tenant, 10, 2101)).toThrow(/2000 e 2100/);
    const november = await createPeriod('11', '30');
    const first = await monthly.prepareMonth(tenant, 10, november.id, person);
    expect(first).toMatchObject({ year: 2026, month: 11, sequence: 1, executionScope: 'INDIVIDUAL',
      entries: [{ employeeId: person, base: '120000.00', priorRunId: null,
        salaryHistory: { professionalHistoryId: professionalHistory.id, salaryHistoryId: salaryHistory.id,
          baseSalary: '120000.00' } }] });
    const same = await monthly.prepareMonth(tenant, 10, november.id);
    expect(same).toMatchObject({ id: first.id, sequence: 1, executionScope: 'COLLECTIVE', entries: [{ employeeId: person }] });
    let approved = await approve(same.id, same.version);
    await expect(monthly.prepareMonth(tenant, 10, november.id)).rejects.toThrow(/Devolva/);
    const reopened = await monthly.returnToDraft(tenant, 20, approved.id, approved.version, 'Rever a preparação');
    expect(reopened.status).toBe('DRAFT');
    expect(await PayrollApproval.count({ where: { companyId: tenant, runId: first.id } })).toBe(2);
    expect(await PayrollEmployeeResultModel.count({ where: { companyId: tenant, runId: first.id } })).toBe(0);
    approved = await approve(first.id, reopened.version);
    await monthly.transition(tenant, 20, first.id, approved.version, 'close');
    await expect(monthly.preparePayroll(tenant, 10, first.id, approved.version + 1)).rejects.toThrow(/rascunho/);
    const supplement = await monthly.prepareMonth(tenant, 10, november.id, person);
    expect(supplement).toMatchObject({ sequence: 2, entries: [{ priorRunId: first.id, base: '0.00', rubrics: [] }] });
    const christmas = await monthly.applyChristmas(tenant, 10, supplement.id, {
      expectedVersion: supplement.version, percentage: 50,
      items: [{ employeeId: person, fingerprint: supplement.entries[0].fingerprint, confirmedMonths: 12, confirmEffectiveService: true }],
    }, false);
    const refreshed = await monthly.preparePayroll(tenant, 10, supplement.id, christmas.version);
    expect(refreshed.entries[0]).toMatchObject({ base: '0.00', christmas: null });
    const confirmed = await monthly.applyChristmas(tenant, 10, supplement.id, {
      expectedVersion: refreshed.version, percentage: 50,
      items: [{ employeeId: person, fingerprint: refreshed.entries[0].fingerprint, confirmedMonths: 12, confirmEffectiveService: true }],
    }, false);
    const final = await approve(supplement.id, confirmed.version);
    const [result] = await monthly.query(tenant, supplement.id, 'results') as Array<{ calculationSnapshot: unknown }>;
    expect(result.calculationSnapshot).toMatchObject({ grossAmount: '60000.00', netAmount: '54000.00',
      lines: [expect.objectContaining({ code: 'CHRISTMAS' }), expect.objectContaining({ code: 'IRT', amount: '6000.00' })] });
    await monthly.transition(tenant, 20, final.id, final.version, 'close');
    const december = await createPeriod('12', '31');
    const incomplete = await monthly.prepareMonth(tenant, 10, december.id, late);
    expect(incomplete.entries[0]).toMatchObject({ employeeId: late, base: null,
      issues: expect.arrayContaining([expect.stringMatching(/admissão/), expect.stringMatching(/base salarial/)]),
    });
    const blocked = await monthly.validate(tenant, 10, incomplete.id, incomplete.version);
    expect(blocked.run.status).toBe('VALIDATION_FAILED');
    expect(blocked.issues).toEqual([expect.objectContaining({ message: expect.stringMatching(/admissão/) })]);
    expect((await monthly.listYears(tenant)).map(row => row.year)).toEqual([2100, 2026]);
  });
  async function process(run: { id: string; version: number }) {
    await service.validate(companyId, 10, run.id, 1);
    await service.start(companyId, 10, run.id, 2);
    const item = await PayrollItem.findOne({ where: { companyId, runId: run.id } });
    await service.processItem(companyId, item!.id);
    return item!;
  }
  test('idempotent create, duplicate regular execution and tenant isolation', async () => {
    const run = await draft('01');
    const input = {
      periodId: run.periodId,
      runType: 'REGULAR' as const,
      executionScope: 'INDIVIDUAL' as const,
      employeeIds: [employeeId],
      idempotencyKey: 'month-01',
    };
    expect((await service.createRun(companyId, 10, input)).id).toBe(run.id);
    await expect(
      service.createRun(companyId, 10, { ...input, runType: 'OFF_CYCLE' }),
    ).rejects.toThrow('different input');
    await expect(
      service.createRun(companyId, 10, { ...input, idempotencyKey: 'duplicate' }),
    ).rejects.toThrow('already belongs');
    await expect(service.get(foreignId, 'runs', run.id)).rejects.toThrow('not found');
    await expect(
      service.createPeriod(companyId, 10, {
        startDate: '2026-01-02',
        endDate: '2026-01-30',
        paymentDate: '2026-01-30',
      }),
    ).rejects.toThrow('overlap');
    await service.cancel(companyId, 10, run.id, 1);
  });
  test('complete calculation, segregation of duties, closing and payment deduplication', async () => {
    const run = await draft('02');
    await expect(service.transition(companyId, 20, run.id, 1, 'close')).rejects.toThrow();
    const item = await process(run);
    await service.processItem(companyId, item.id);
    expect(await PayrollEmployeeResultModel.count({ where: { companyId, runId: run.id } })).toBe(1);
    expect(await PayrollInputSnapshotModel.count({ where: { companyId, runId: run.id } })).toBe(1);
    const ready = await service.get(companyId, 'runs', run.id);
    const submitted = await service.transition(companyId, 10, run.id, ready.version, 'submit');
    await expect(
      service.transition(companyId, 10, run.id, submitted.version, 'approve'),
    ).rejects.toThrow('different operator');
    const approved = await service.transition(companyId, 20, run.id, submitted.version, 'approve');
    await service.transition(companyId, 20, run.id, approved.version, 'close');
    await service.transition(companyId, 20, run.id, approved.version, 'close');
    expect(await PayrollClosing.count({ where: { companyId, runId: run.id } })).toBe(1);
    const closed = await service.get(companyId, 'runs', run.id);
    await service.preparePayments(companyId, 20, run.id, closed.version);
    await service.preparePayments(companyId, 20, run.id, closed.version);
    expect(await PayrollInstruction.count({ where: { companyId, runId: run.id } })).toBe(1);
    await expect(service.cancel(companyId, 10, run.id, closed.version)).rejects.toThrow();
    expect(
      await PayrollOutboxModel.count({
        where: { companyId, aggregateId: run.id, eventType: 'payroll.run.closed' },
      }),
    ).toBe(1);
    const exported = await service.requestExport(companyId, 20, run.id, 'XLSX', 'export-feb');
    await service.buildExport(companyId, exported.id);
    expect(
      (await service.downloadExport(companyId, exported.id)).buffer.subarray(0, 2).toString(),
    ).toBe('PK');
    const pdf = await service.requestExport(companyId, 20, run.id, 'PDF', 'export-feb-pdf');
    await service.buildExport(companyId, pdf.id);
    expect((await service.downloadExport(companyId, pdf.id)).buffer.subarray(0, 8).toString()).toBe(
      '%PDF-1.4',
    );
    await expect(service.downloadExport(foreignId, pdf.id)).rejects.toThrow('not found');
  });
  test('failed employee can retry without duplicating prior financial results', async () => {
    const run = await draft('03');
    fail = true;
    const item = await process(run);
    fail = false;
    const failed = await service.get(companyId, 'runs', run.id);
    expect(failed.status).toBe('FAILED');
    expect(await service.query(companyId, run.id, 'summary')).toEqual({ employees: 1, calculatedEmployees: 0, totals: null });
    expect(await service.query(companyId, run.id, 'issues')).toMatchObject([
      { employeeId, data: { code: 'CALCULATION_FAILED', message: expect.any(String) } },
    ]);
    await expect(
      service.transition(companyId, 20, run.id, failed.version, 'approve'),
    ).rejects.toThrow();
    await service.start(companyId, 10, run.id, failed.version, true);
    await service.processItem(companyId, item.id);
    const ready = await service.get(companyId, 'runs', run.id);
    expect(ready.status).toBe('READY_FOR_REVIEW');
    await expect(service.returnToDraft(companyId, 20, run.id, ready.version, 'ab')).rejects.toThrow(/3 caracteres/);
    expect(await PayrollEmployeeResultModel.count({ where: { companyId, runId: run.id } })).toBe(1);
    const approved = await service.transition(companyId, 20, run.id, ready.version, 'approve');
    expect(approved.status).toBe('APPROVED');
  });
  test('validation commands queue durably and capture immutable inputs asynchronously', async () => {
    const run = await draft('04');
    const first = await service.queueValidation(companyId, 10, run.id, 1);
    const repeated = await service.queueValidation(companyId, 10, run.id, 1);
    expect(first.id).toBe(repeated.id);
    await service.processValidation(companyId, first.id);
    expect(await PayrollInputSnapshotModel.count({ where: { companyId, runId: run.id } })).toBe(1);
    const validated = await service.get(companyId, 'runs', run.id);
    expect(validated.version).toBe(3);
    await service.start(companyId, 10, run.id, validated.version);
  });
  test('retains valid rows but blocks complete payroll totals and approval when one calculation fails', async () => {
    const another = randomUUID();
    await EmployeeModel.create({ id: another, companyId, employeeNumber: 'PARTIAL-002', firstName: 'Ana',
      lastName: 'Teste', admissionDate: new Date('2026-01-01') });
    const period = await service.createPeriod(companyId, 10, {
      startDate: '2026-09-01', endDate: '2026-09-28', paymentDate: '2026-09-28',
    });
    await service.changePeriod(companyId, 10, period.id, 1, 'open');
    const run = await service.createRun(companyId, 10, { periodId: period.id, runType: 'REGULAR',
      executionScope: 'COLLECTIVE', employeeIds: [employeeId, another], idempotencyKey: 'partial-09' });
    failedEmployee = another;
    try {
      const validation = await service.validate(companyId, 10, run.id, run.version);
      await service.start(companyId, 10, run.id, validation.run.version);
      for (const item of await PayrollItem.findAll({ where: { companyId, runId: run.id } }))
        await service.processItem(companyId, item.id);
    } finally {
      failedEmployee = undefined;
    }
    const partial = await service.get(companyId, 'runs', run.id);
    expect(partial.status).toBe('PARTIALLY_PROCESSED');
    expect(await service.query(companyId, run.id, 'results')).toMatchObject([{ employeeId }]);
    expect(await service.query(companyId, run.id, 'issues')).toMatchObject([{ employeeId: another }]);
    expect(await service.query(companyId, run.id, 'summary')).toEqual({ employees: 2, calculatedEmployees: 1, totals: null });
    await expect(service.transition(companyId, 20, run.id, partial.version, 'approve')).rejects.toThrow(/transition/);
  });
  test('approval policy is captured at submission and requires different approvers', async () => {
    await service.policy(companyId, 10, { code: 'DUAL', requiredApprovals: 2 });
    const run = await draft('05');
    await process(run);
    const ready = await service.get(companyId, 'runs', run.id);
    const submitted = await service.transition(companyId, 10, run.id, ready.version, 'submit');
    await service.policy(companyId, 10, { code: 'SINGLE', requiredApprovals: 1 });
    const first = await service.transition(companyId, 20, run.id, submitted.version, 'approve');
    expect(first.status).toBe('SUBMITTED');
    await expect(
      service.transition(companyId, 20, run.id, first.version, 'approve'),
    ).rejects.toThrow('already approved');
    const second = await service.transition(companyId, 30, run.id, first.version, 'approve');
    expect(second.status).toBe('APPROVED');
  });
  test('regularization preserves the original result and blocks duplicate adjustments', async () => {
    const original = await PayrollRunModel.findOne({ where: { companyId, status: 'CLOSED' } });
    const period = await service.createPeriod(companyId, 10, {
      startDate: '2026-06-01',
      endDate: '2026-06-28',
      paymentDate: '2026-06-28',
    });
    await service.changePeriod(companyId, 10, period.id, 1, 'open');
    const input = {
      periodId: period.id,
      runType: 'CORRECTION' as const,
      executionScope: 'INDIVIDUAL' as const,
      employeeIds: [employeeId],
      idempotencyKey: 'correction-1',
      originalRunId: original!.id,
      reason: 'Corrected source information',
    };
    const correction = await service.createRun(companyId, 10, input);
    await expect(
      service.createRun(companyId, 10, { ...input, idempotencyKey: 'correction-2' }),
    ).rejects.toThrow('adjustment already exists');
    await process(correction);
    expect((await service.get(companyId, 'runs', original!.id)).status).toBe('CLOSED');
    expect(
      await PayrollEmployeeResultModel.count({ where: { companyId, runId: original!.id } }),
    ).toBe(1);
  });
  test('carries the original monthly absence cut and requires reconciliation if the signature changes', async () => {
    try {
      absenceSignature = 'a'.repeat(64);
      const original = await draft('07');
      await process(original);
      const ready = await service.get(companyId, 'runs', original.id);
      const submitted = await service.transition(companyId, 10, original.id, ready.version, 'submit');
      const approved = await service.transition(companyId, 20, original.id, submitted.version, 'approve');
      await service.transition(companyId, 20, original.id, approved.version, 'close');

      const supplement = await service.createRun(companyId, 10, {
        periodId: original.periodId, runType: 'SUPPLEMENTARY', executionScope: 'INDIVIDUAL',
        employeeIds: [employeeId], idempotencyKey: 'absence-supplement', originalRunId: original.id,
        reason: 'Complemento da mesma competência',
      });
      absenceSignature = 'b'.repeat(64);
      const failed = await service.validate(companyId, 10, supplement.id, 1);
      expect(failed.run.status).toBe('VALIDATION_FAILED');
      absenceSignature = 'a'.repeat(64);
      const validated = await service.validate(companyId, 10, supplement.id, failed.run.version);
      const input = await PayrollInputSnapshotModel.findOne({ where: { companyId, runId: supplement.id } });
      expect(input?.get('snapshotData')).toMatchObject({ data: { absencePlan: {
        signature: absenceSignature, carriedBaseCut: '10.00',
      } } });
      await service.start(companyId, 10, supplement.id, validated.run.version);
      const item = await PayrollItem.findOne({ where: { companyId, runId: supplement.id } });
      await service.processItem(companyId, item!.id);
      expect((await PayrollAdjustment.findOne({ where: { companyId, runId: supplement.id } }))?.get('data'))
        .toMatchObject({ netDifference: '0.00' });
    } finally {
      absenceSignature = undefined;
    }
  });
  test('applies Christmas atomically, keeps the rubric identity and reopens calculated payroll with immutable evidence', async () => {
    const another = randomUUID();
    await EmployeeModel.create({
      id: another, companyId, employeeNumber: 'PAY-NATAL', firstName: 'Luís', lastName: 'Teste',
      admissionDate: new Date('2026-07-01'),
    });
    const inheritedId = randomUUID();
    const prepareSalary = async (_company: number, id: string, startDate: string, endDate: string):
    Promise<PayrollSalaryPreparation> => ({
      employeeId: id, employee: { admissionDate: id === another ? '2026-07-01' : '2025-01-01', terminationDate: null },
      salarySnapshotId: `salary:${id}`, contractSnapshotId: `contract:${id}`,
      salaryHistory: { baseSalary: '300000.00', sourceReference: `history:${id}` },
      professionalHistory: { id }, segments: [{ startDate, endDate, contract: {}, salary: { resolvedComponents: [
        { code: 'BASE_SALARY', type: 'BASE_SALARY', frequency: 'MONTHLY', currency: 'AOA', amount: '300000.00' },
        { code: 'MEAL', type: 'ALLOWANCE', currency: 'AOA', amount: '22000.00' },
        ...(id === employeeId ? [{ id: inheritedId, code: 'NATAL', type: 'ALLOWANCE', currency: 'AOA', amount: '100.50' }] : []),
      ] } }],
    });
    const engine = new PayrollWorkflowService({
      prepareSalary,
      read: async (company, payrollRunId, id, startDate, endDate, prepared) => {
        const data = prepared ?? await prepareSalary(company, id, startDate, endDate);
        return { companyId: company, payrollRunId, employeeId: id, period: { startDate, endDate },
          salarySnapshotId: data.salarySnapshotId, contractSnapshotId: data.contractSnapshotId, legalRuleSetVersion: 'fixture-natal',
          data: { ...data, legalRules: {
            ruleSetId: 'fixture', version: 'fixture-natal', jurisdiction: 'AO', status: 'PUBLISHED',
            sourceReference: 'fixture', effectiveFrom: '2026-01-01',
            roundingPolicy: { mode: 'HALF_UP', scale: 2 }, laborRules: { prorationBasis: 'CALENDAR_DAYS' },
            socialSecurityRules: { employeeRate: '0', employerRate: '0' },
            incomeTaxRules: { calculation: 'PROGRESSIVE', brackets: [{ from: '0', rate: '0' }] },
            deductionRules: { protectedNetAmount: '0' },
          } } };
      },
    }, new PayrollCalculatorAdapter(), new SequelizePayrollPersistence(), { reserve: async () => {} },
    { pdf: payrollPdf, xlsx: payrollXlsx });
    const newRun = async (month: string, end: string) => {
      const period = await engine.createPeriod(companyId, 10, {
        startDate: `2026-${month}-01`, endDate: `2026-${month}-${end}`, paymentDate: `2026-${month}-${end}`,
      });
      await engine.changePeriod(companyId, 10, period.id, period.version, 'open');
      return engine.createRun(companyId, 10, { periodId: period.id, runType: 'REGULAR', executionScope: 'COLLECTIVE',
        employeeIds: [employeeId, another], idempotencyKey: `natal-${month}` });
    };
    const calculate = async (runId: string, version: number) => {
      const checked = await engine.validate(companyId, 10, runId, version);
      expect(checked.issues).toEqual([]);
      await engine.start(companyId, 10, runId, checked.run.version);
      const items = await PayrollItem.findAll({ where: { companyId, runId } });
      for (const row of items) await engine.processItem(companyId, row.id);
      const ready = await engine.get(companyId, 'runs', runId);
      expect(ready.status).toBe('READY_FOR_REVIEW');
      return ready;
    };
    const nov = await newRun('11', '30');
    const prepared = await engine.preparePayroll(companyId, 10, nov.id, nov.version);
    expect(Object.fromEntries(prepared.entries.map(item => [item.employeeId, item.suggestedMonths])))
      .toEqual({ [employeeId]: 12, [another]: 6 });
    const entries = (view: typeof prepared) => view.entries.map(item => ({
      employeeId: item.employeeId, fingerprint: item.fingerprint, confirmedMonths: item.employeeId === employeeId ? 7 : 6,
      confirmEffectiveService: true as const,
    }));
    const individual = await engine.applyChristmas(companyId, 10, nov.id, {
      expectedVersion: prepared.version, percentage: 50, items: [entries(prepared).find(entry => entry.employeeId === employeeId)!],
    }, false);
    expect(individual.entries.find(entry => entry.employeeId === employeeId)?.christmas)
      .toMatchObject({ id: inheritedId, code: 'NATAL', amount: '87500.00' });
    const first = await calculate(nov.id, individual.version);
    const view = await engine.getPreparation(companyId, nov.id);
    const batch = { expectedVersion: view.version, percentage: 100 as const, foundation: 'Fundamento contratual confirmado',
      items: entries(view) };
    await expect(engine.applyChristmas(companyId, 10, nov.id, { ...batch, items: [batch.items[0]] }, true)).rejects.toThrow();
    await expect(engine.applyChristmas(companyId, 10, nov.id, { ...batch, items: [
      batch.items[0], { ...batch.items[1], fingerprint: '0'.repeat(64) },
    ] }, true)).rejects.toThrow('Os dados apresentados mudaram');
    expect(await engine.getPreparation(companyId, nov.id)).toEqual(view);
    const applied = await engine.applyChristmas(companyId, 10, nov.id, batch, true);
    expect(applied.status).toBe('DRAFT');
    expect(Object.fromEntries(applied.entries.map(item => [item.employeeId, item.christmas?.amount])))
      .toEqual({ [employeeId]: '175000.00', [another]: '150000.00' });
    expect(applied.entries.find(item => item.employeeId === employeeId)?.christmas?.id).toBe(inheritedId);
    expect(await PayrollEmployeeResultModel.count({ where: { companyId, runId: nov.id } })).toBe(0);
    expect(await PayrollInputSnapshotModel.count({ where: { companyId, runId: nov.id, preparationVersion: first.preparationVersion } })).toBe(2);
    const recalculated = await calculate(nov.id, applied.version);
    const row = await PayrollEmployeeResultModel.findOne({ where: { companyId, runId: nov.id, employeeId } });
    const result = row?.get('calculationSnapshot') as { lines: Array<{ code: string; amount: string }> };
    expect(result.lines.filter(line => line.code === 'NATAL')).toEqual([expect.objectContaining({ amount: '175000.00' })]);
    expect(await PayrollInputSnapshotModel.count({ where: { companyId, runId: nov.id } })).toBe(4);
    const submitted = await engine.transition(companyId, 10, nov.id, recalculated.version, 'submit');
    const approved = await engine.transition(companyId, 20, nov.id, submitted.version, 'approve');
    const closed = await engine.transition(companyId, 20, nov.id, approved.version, 'close');
    await expect(engine.preparePayroll(companyId, 10, nov.id, closed.version)).rejects.toThrow();
    const dec = await newRun('12', '31');
    const december = await engine.preparePayroll(companyId, 10, dec.id, dec.version);
    await expect(engine.applyChristmas(companyId, 10, dec.id, {
      expectedVersion: december.version, percentage: 50, items: entries(december),
    }, true)).rejects.toThrow('Já existe Natal positivo');
  });
  test('HTTP routes enforce granular permissions before accessing salaries', async () => {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.user = { userId: 10 } as typeof req.user;
      req.tenant = { companyId } as typeof req.tenant;
      next();
    });
    const actions: string[] = [];
    const module = createPayrollModule({
      service,
      audit: { record: async event => { actions.push(event.action); } },
      requirePermission: (permission) => (req, res, next) => {
        if (!(req.header('X-Permission') ?? '').split(',').includes(permission)) {
          res.sendStatus(403);
          return;
        }
        next();
      },
    });
    app.use('/payroll', module.routes);
    const simulation = {
      month: '2026-11', baseSalary: '100000', allowance: '7500', annualAllowance: '30000',
      deduction: '5000', deductionAuthorized: true, rounding: 'HALF_EVEN',
    };
    const runCount = await PayrollRunModel.count({ where: { companyId } });
    expect((await request(app).post('/payroll/engine/simulate')
      .set('X-Permission', 'payroll:read').send(simulation)).status).toBe(403);
    const result = await request(app).post('/payroll/engine/simulate')
      .set('X-Permission', 'payroll:read,payroll:runs:create').send(simulation);
    expect(result.status).toBe(200);
    expect(result.headers['cache-control']).toBe('no-store');
    expect(result.body.data).toMatchObject({ tenantId: companyId, netAmount: '99500.00' });
    const monthly = await request(app).post('/payroll/engine/simulate')
      .set('X-Permission', 'payroll:read,payroll:runs:create')
      .send({ month: '2026-11', baseSalary: '300000.00', regime: 'GENERAL', rubrics: [] });
    expect(monthly.status).toBe(200);
    expect(monthly.body.data).toMatchObject({ simulation: true, netAmount: '243370.00',
      incomeTax: '47630.00', totalEmployerCost: '324000.00' });
    const retired = await request(app).post('/payroll/engine/simulate')
      .set('X-Permission', 'payroll:read,payroll:runs:create')
      .send({
        month: '2026-11', baseSalary: '300000.00', regime: 'RETIRED',
        rubrics: [
          { id: randomUUID(), code: 'MEAL', amount: '20000.00' },
          { id: randomUUID(), code: 'MEAL', amount: '20000.00' },
          { id: randomUUID(), code: 'TRANSPORT', amount: '40000.00' },
          { id: randomUUID(), code: 'VACATION', amount: '20000.00' },
        ],
      });
    expect(retired.status).toBe(200);
    expect(retired.body.data).toMatchObject({
      simulation: true, contributionBase: '380000.00', taxableAmount: '309600.00',
      employeeSocialSecurity: '30400.00', employerSocialSecurity: '30400.00',
      incomeTax: '51074.00', netAmount: '318526.00', totalEmployerCost: '430400.00',
    });

    const overtime = await request(app).post('/payroll/engine/daytime-overtime')
      .set('X-Permission', 'payroll:read')
      .send({ baseSalary: '228800.00', weeklyHours: '44', monthlyMinutes: 45 });
    expect(overtime.status).toBe(200);
    expect(overtime.body.data).toMatchObject({ hourlyReference: '1200.00', payableMinutes: 60, amount: '1800.00' });
    expect(await PayrollRunModel.count({ where: { companyId } })).toBe(runCount);

    const competence = '2026-10';
    const dates = { startDate: '2026-10-01', endDate: '2026-10-31' };
    const period = await service.createPeriod(companyId, 10, { ...dates, paymentDate: dates.endDate });
    await CompanyModel.update({ profile: { inssRegistration: '004657912' } }, { where: { id: companyId } });
    const id = randomUUID();
    const snapshotId = randomUUID();
    await PayrollRunModel.create({ id, companyId, periodId: period.id, runType: 'REGULAR', executionScope: 'COLLECTIVE',
      employeeIds: [employeeId], status: 'READY_FOR_REVIEW', version: 3, preparationVersion: 1, createdBy: 10,
      idempotencyKey: id, requestHash: 'inss-fixture', year: 2026, month: 10, sequence: 1 });
    const source = { companyId, employeeId, payrollRunId: id, period: dates, legalRuleSetVersion: 'fixture-inss-2026',
      data: { payrollRegime: 'GENERAL', salaryHistory: { baseSalary: '100000.00' },
        employee: { firstName: 'João', lastName: 'Conceição', admissionDate: '2024-02-29' },
        fiscalIdentity: { inss: '00123', nif: '123456789', companyNif: '987654321', province: '', municipality: '' } } };
    const inputHash = hash(source);
    await PayrollInputSnapshotModel.create({ id: snapshotId, companyId, runId: id, employeeId, inputHash, preparationVersion: 1,
      snapshotData: { ...source, inputSnapshotId: snapshotId, inputHash } });
    const calculation = new PayrollCalculationService().calculate({
      tenantId: companyId, employeeId, payrollRunId: id, period: dates, currency: 'AOA', inputHash, engineVersion: AO_2026_ENGINE,
      legalRules: { ...ao2026Definition, compatibility: { engineVersions: [AO_2026_ENGINE] },
        ruleSetId: 'fixture', version: source.legalRuleSetVersion, status: 'PUBLISHED',
        jurisdiction: 'AO', effectiveFrom: '2026-01-01', sourceReference: 'fixture' }, regime: 'GENERAL',
      segments: [{ ...dates, baseSalary: '100000.00', components: [{ kind: 'EARNING', code: 'MEAL', amount: '40000.00', sourceReference: 'meal' }] }],
    });
    const totals = { grossAmount: calculation.grossAmount, netAmount: calculation.netAmount,
      deductionsAmount: calculation.totalDeductions, employerCostsAmount: calculation.employerSocialSecurity };
    await PayrollEmployeeResultModel.create({ id: randomUUID(), companyId, runId: id, employeeId, currency: 'AOA', ...totals,
      calculationSnapshot: { ...calculation, ...totals, inputHash, inputSnapshotId: snapshotId, engineVersion: AO_2026_ENGINE,
        legalRuleSetVersion: source.legalRuleSetVersion, calculationTraceId: calculation.trace.calculationTraceId,
        calculationTrace: calculation.trace } });
    await PayrollItem.create({ id: randomUUID(), companyId, runId: id, employeeId, key: id, status: 'COMPLETED', version: 1, data: {} });
    const inssRequest = () => request(app).post('/payroll/inss/exports').send({ month: competence });
    const grants = 'payroll:export,payroll:results:read-sensitive';
    expect((await inssRequest().set('X-Permission', 'payroll:export')).status).toBe(403);
    const exported = await inssRequest().set('X-Permission', grants);
    expect(exported.status).toBe(200);
    expect(exported.headers['cache-control']).toBe('no-store');
    expect(exported.headers['content-disposition']).toBe('attachment; filename="46579122026100.txt"');
    const [header, worker, footer] = exported.text.split('\r\n');
    expect([header, worker, footer].map(line => line.length)).toEqual([180, 180, 180]);
    expect(header.slice(0, 20)).toBe('0027102026N004657912');
    expect(worker.slice(31, 106).trim()).toBe('JOAO CONCEICAO');
    expect(worker.slice(106, 142)).toBe('000000100000000000000400000029022024');
    expect(footer).toBe('99' + '0'.repeat(48) + ' '.repeat(130));
    expect(actions).toContain('payroll.inss.exported');

    expect((await request(app).get('/payroll/periods')).status).toBe(403);
    expect(
      (await request(app).get('/payroll/periods').set('X-Permission', 'payroll:read')).status,
    ).toBe(200);
  });
});
