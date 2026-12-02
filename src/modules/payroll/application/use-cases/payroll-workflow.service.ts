import { PayrollPreparationService } from './payroll-preparation.service';
import {
  PayrollLoanReservationPort,
  PayrollClosingControlsPort,
  PayrollDocumentExportPort,
  PayrollExportRendererPort,
} from '../ports/payroll-persistence.port';
import {
  PayrollPersistencePort,
  PayrollResultRecord as Result,
} from '../ports/payroll-persistence.port';
import {
  RecordStoreContext,
  RecordFilter as Op,
} from '../../../../shared/application/ports/record-store.port';

import { randomUUID } from 'crypto';

import {
  AppError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
  ValidationError,
} from '../../../../shared/errors/app.error';
import { PayrollCalculationResult, PayrollCalculatorPort, PayrollInputSnapshot } from '../ports/payroll-calculator.port';
import { PayrollSourceReaderPort } from '../ports/payroll-integrations.port';
import type { PayrollAbsencePlan } from '../../../payroll-engine/domain/calculators/absence-deduction.calculator';
import { isAutomaticLoanReference, loanMovementReference, PayrollLoanMovement } from '../../../loans/domain/payroll-loan-movement';
import { PayrollEngineError } from '../../../payroll-engine/domain/errors/payroll-engine.error';
import { cents, hash, money, signedCents, validateCalculation } from '../../domain/payroll-result';
import { AO_2026_ENGINE } from '../../../payroll-engine/domain/rules/ao-2026';
import { isBaseSalary, monthlyPreparation, PayrollSalaryPreparation } from '../../domain/payroll-preparation';
import type { PayrollEngineInput } from '../../../payroll-engine/domain/contracts/payroll-engine.contract';
import { PayrollPeriod } from '../../domain/payroll';
import type { TransactionalAuditPort } from '../../../audit/application/ports/audit-engine.ports';

export class PayrollWorkflowService extends PayrollPreparationService {
  constructor(
    sources: PayrollSourceReaderPort,
    private readonly calculator: PayrollCalculatorPort,
    persistence: PayrollPersistencePort,
    private readonly loans: PayrollLoanReservationPort,
    private readonly renderer: PayrollExportRendererPort,
    private readonly closingControls?: PayrollClosingControlsPort,
    private readonly documents?: PayrollDocumentExportPort,
    audit?: TransactionalAuditPort,
  ) {
    super(sources, persistence, audit);
  }
  queueValidation(companyId: number, actor: number, runId: string, expectedVersion: number) {
    return this.transaction(companyId, async (transaction) => {
      const key = `validation:${runId}:${expectedVersion}`;
      const existing = await this.persistence.collections.payrollBatch.findOne({
        where: { companyId, key },
        transaction,
      });
      if (existing) return existing;
      const run = await this.locked(companyId, runId, transaction, expectedVersion);
      if (!['DRAFT', 'VALIDATION_FAILED'].includes(run.status))
        throw new ConflictError('Execution cannot start validation.');
      await this.persistence.runs.update(
        run,
        { status: 'VALIDATING', version: run.version + 1 },
        { transaction },
      );
      return this.persistence.collections.payrollBatch.create(
        this.record(
          companyId,
          runId,
          key,
          { jobType: 'VALIDATION', actorUserId: actor, expectedVersion: run.version },
          'PENDING',
        ),
        { transaction },
      );
    });
  }
  async processValidation(companyId: number, batchId: string) {
    const claimed = await this.transaction(companyId, async (transaction) => {
      const batch = await this.persistence.collections.payrollBatch.findOne({
        where: { companyId, id: batchId },
        transaction,
        forUpdate: true,
      });
      if (
        !batch ||
        batch.status === 'COMPLETED' ||
        (batch.status === 'PROCESSING' && Number(batch.data.leaseUntil) > Date.now())
      )
        return null;
      const run = await this.locked(companyId, batch.runId!, transaction);
      if (run.status !== 'VALIDATING' || run.version !== Number(batch.data.expectedVersion)) {
        await this.persistence.update(batch, { status: 'COMPLETED' }, { transaction });
        return null;
      }
      await this.persistence.update(
        batch,
        { status: 'PROCESSING', data: { ...batch.data, leaseUntil: Date.now() + 600000 } },
        { transaction },
      );
      return batch;
    });
    if (!claimed) return;
    await this.validate(
      companyId,
      Number(claimed.data.actorUserId),
      claimed.runId!,
      Number(claimed.data.expectedVersion),
    );
    await this.transaction(companyId, async (transaction) => {
      await this.persistence.collections.payrollBatch.updateWhere(
        { status: 'COMPLETED' },
        { where: { companyId, id: batchId }, transaction },
      );
    });
  }
  async validate(companyId: number, actor: number, runId: string, expectedVersion: number) {
    const run = await this.get(companyId, 'runs', runId);
    const period = await this.get(companyId, 'periods', run.periodId);
    const originalRun = run.originalRunId ? await this.get(companyId, 'runs', run.originalRunId) : null;
    const originalPeriod = originalRun ? await this.get(companyId, 'periods', originalRun.periodId) : null;
    const historical = originalPeriod && ['CORRECTION', 'RETROACTIVE'].includes(run.runType);
    const calculationPeriod = historical ? originalPeriod : period;
    const monthly = run.monthlyPreparation || (run.runType === 'REGULAR' &&
      PayrollPeriod.isFullMonth(period.startDate, period.endDate));
    if (!['DRAFT', 'VALIDATION_FAILED', 'VALIDATING'].includes(run.status))
      throw new ConflictError('Execution cannot be validated in this state.');
    const preparations = await this.transaction(companyId, transaction => this.preparationEntries(run, transaction, false));
    const closedMonth = monthly ? await this.transaction(companyId, transaction =>
      this.closedMonthRuns(companyId, run, transaction)) : [];
    // Sources are read outside the financial transaction. Commit verifies the version.
    const snapshots: PayrollInputSnapshot[] = [];
    const issues: Array<{ employeeId: string; message: string }> = [];
    for (const employeeId of run.employeeIds) {
      try {
        const closed = closedMonth.filter(previous => previous.employeeIds.includes(employeeId));
        const first = closed[0];
        let prepared = preparations.get(employeeId);
        if (monthly && first && !prepared && this.sources.prepareSalary) {
          const salary = await this.sources.prepareSalary(companyId, employeeId, period.startDate, period.endDate, false, true);
          prepared = monthlyPreparation(salary, first.id);
        }
        if (monthly && prepared && prepared.priorRunId !== first?.id)
          throw new ConflictError('O primeiro fecho do mês mudou. Actualize a preparação salarial.');
        const source = await this.sources.read(
          companyId,
          runId,
          employeeId,
          calculationPeriod.startDate,
          calculationPeriod.endDate,
          prepared?.salary,
          monthly || ['REGULAR', 'SUPPLEMENTARY'].includes(run.runType),
        );
        if (
          source.companyId !== companyId ||
          source.payrollRunId !== runId ||
          source.employeeId !== employeeId ||
          !source.legalRuleSetVersion ||
          !source.salarySnapshotId ||
          !source.contractSnapshotId
        )
          throw new ValidationError('Incomplete or incompatible source snapshot.');
        if ((source.data.legalRules as { payrollProfile?: string } | undefined)?.payrollProfile === AO_2026_ENGINE &&
            !['REGULAR', 'SUPPLEMENTARY', 'SIMULATION'].includes(run.runType))
          throw new ValidationError('Use a folha regular ou o complemento da mesma competência. Este tipo exige tratamento próprio.');
        source.data = {
          ...source.data,
          runType: run.runType,
          executionScope: run.executionScope,
          postingPeriod: { startDate: period.startDate, endDate: period.endDate },
          ...(prepared?.christmas ? { christmas: prepared.christmas } : {}),
          ...(prepared?.monthlyRubrics ? { monthlyRubrics: prepared.monthlyRubrics } : {}),
        };
        if (monthly && first) {
          source.data.monthlyOpening = await this.monthOpening(source, closed.map(previous => previous.id));
          const openingResult = (await this.query(companyId, first.id, 'results') as Result[])
            .find(row => row.employeeId === employeeId);
          if (!openingResult) throw new ConflictError('Falta o primeiro resultado fechado do mês.');
          await this.carrySupplementaryAbsenceCut(companyId, first.id, employeeId, source.data, openingResult);
          const plan = source.data.absencePlan as PayrollAbsencePlan | undefined;
          if (plan?.minutes) source.data.absencePlan = { ...plan, alreadyApplied: true };
        } else if (monthly && (run.monthlyPreparation || source.data.salaryHistory)) {
          const history = source.data.salaryHistory as PayrollSalaryPreparation['salaryHistory'] | undefined;
          const segments = source.data.segments as PayrollSalaryPreparation['segments'] | undefined;
          const bases = segments?.flatMap(segment => segment.salary.resolvedComponents.filter(isBaseSalary)) ?? [];
          if (!history?.baseSalary || cents(history.baseSalary) <= 0n || bases.length !== 1 ||
              cents(String(bases[0].amount)) !== cents(history.baseSalary))
            throw new ConflictError('O salário-base deve coincidir com a memória histórica do mês.');
        }
        if (monthly) source.data.monthClosingRunIds = closed.map(previous => previous.id);
        const { originalRunId } = run;
        if (originalRunId) {
          const original = (await this.query(companyId, originalRunId, 'results')) as Result[];
          const result = original.find((row) => row.employeeId === employeeId);
          if (!result) throw new ConflictError('Original result missing.');
          source.data = {
            ...source.data,
            originalResult: result,
            regularizationReason: run.reason,
            runType: run.runType,
          };
          if (run.runType === 'SUPPLEMENTARY' && !monthly)
            await this.carrySupplementaryAbsenceCut(companyId, String(originalRunId), employeeId, source.data, result);
          if (!source.data.monthlyOpening && originalPeriod && Array.isArray(source.data.automaticLoanDeductions) &&
              (historical || originalPeriod.startDate.slice(0, 7) === calculationPeriod.startDate.slice(0, 7)))
            this.carryOriginalLoanDeductions(source.data, result, Boolean(historical));
        }
        const absencePlan = source.data.absencePlan as PayrollAbsencePlan | undefined;
        if (absencePlan?.minutes && !['REGULAR', 'SUPPLEMENTARY', 'CORRECTION', 'RETROACTIVE', 'SIMULATION'].includes(run.runType))
          throw new ConflictError('O desconto já pertence ao plano mensal. Use o processamento regular ou a reconciliação.');
        // Hash the JSON representation which is read back from persistence. Source records can contain Date instances.
        const persistedSource = JSON.parse(JSON.stringify(source)) as typeof source;
        snapshots.push({ ...persistedSource, inputSnapshotId: randomUUID(), inputHash: hash(persistedSource) });
      } catch (error) {
        issues.push({
          employeeId,
          message:
            error instanceof AppError
              ? error.message
              : 'Source data unavailable. Retry validation after correcting the integration.',
        });
      }
    }
    return this.transaction(companyId, async (transaction) => {
      await this.persistence.lockCompany(companyId, transaction);
      const current = await this.locked(companyId, runId, transaction, expectedVersion);
      if (!['DRAFT', 'VALIDATION_FAILED', 'VALIDATING'].includes(current.status))
        throw new ConflictError('Execution changed while validating.');
      await this.persistence.collections.payrollIssue.destroy({
        where: { companyId, runId },
        transaction,
      });
      for (const issue of issues)
        await this.persistence.collections.payrollIssue.create(
          this.record(
            companyId,
            runId,
            `${runId}:${issue.employeeId}`,
            { severity: 'BLOCKING', code: 'INVALID_SOURCE', message: issue.message },
            'OPEN',
            issue.employeeId,
          ),
          { transaction },
        );
      if (!issues.length) {
        for (const snapshot of snapshots) {
          const existing = await this.persistence.inputs.findOne({
            where: { companyId, runId, employeeId: snapshot.employeeId, preparationVersion: current.preparationVersion },
            transaction,
          });
          if (existing && existing.inputHash !== snapshot.inputHash)
            throw new ConflictError('Validated inputs are immutable; create a new execution.');
          if (!existing)
            await this.persistence.inputs.create(
              {
                id: snapshot.inputSnapshotId,
                companyId,
                runId,
                employeeId: snapshot.employeeId,
                preparationVersion: current.preparationVersion,
                inputHash: snapshot.inputHash,
                snapshotData: snapshot,
              },
              { transaction },
            );
        }
      }
      await this.persistence.runs.update(
        current,
        {
          status: issues.length ? 'VALIDATION_FAILED' : 'VALIDATING',
          version: current.version + 1,
        },
        { transaction },
      );
      await this.event(companyId, runId, 'payroll.run.validation-completed', actor, transaction);
      return { run: current, issues };
    });
  }

  private async monthOpening(source: Omit<PayrollInputSnapshot, 'inputSnapshotId' | 'inputHash'>,
    runIds: string[]): Promise<NonNullable<PayrollEngineInput['monthlyOpening']>> {
    const { companyId, employeeId, data } = source;
    const segments = data.segments as PayrollSalaryPreparation['segments'];
    if (!Array.isArray(segments) || segments.some(segment => segment.salary.resolvedComponents
      .some(component => isBaseSalary(component) && cents(String(component.amount)) > 0n)))
      throw new ConflictError('O complemento mensal não pode repetir o salário-base.');
    return this.transaction(companyId, async transaction => {
      const where = { companyId, employeeId, runId: { [Op.in]: runIds } };
      const results = await this.persistence.results.findAll({ where, transaction });
      const inputs = await this.persistence.inputs.findAll({ where, transaction });
      const earnings = new Map<string, bigint>();
      let inssEmployee = 0n, inssEmployer = 0n, irt = 0n, other = 0n, lineCount = 0;
      const lineIds: string[] = [];
      const isProfile = (data.legalRules as { payrollProfile?: string } | undefined)?.payrollProfile === AO_2026_ENGINE;
      if (results.length !== runIds.length) throw new ConflictError('Faltam resultados fechados do mês.');
      for (const row of results) {
        const result = validateCalculation(row.calculationSnapshot);
        const evidence = row.calculationSnapshot as { inputSnapshotId?: string; inputHash?: string };
        const previous = inputs.find(input => input.runId === row.runId && input.id === evidence.inputSnapshotId &&
          input.inputHash === evidence.inputHash)?.snapshotData as PayrollInputSnapshot | undefined;
        const monthly = result.monthly as { lineCount: number; lineIds: string[] } | undefined;
        if (isProfile && (result.engineVersion !== AO_2026_ENGINE || !Array.isArray(monthly?.lineIds) ||
            monthly.lineCount !== monthly.lineIds.length))
          throw new ConflictError('O fecho anterior pertence a uma versão incompatível do motor.');
        lineCount += monthly?.lineCount ?? 0;
        lineIds.push(...monthly?.lineIds ?? []);
        if (!previous || result.currency !== 'AOA' || source.legalRuleSetVersion !== previous.legalRuleSetVersion ||
            data.payrollRegime !== previous.data.payrollRegime ||
            !data.salaryHistory || !previous.data.salaryHistory || !data.legalRules || !previous.data.legalRules ||
            source.contractSnapshotId !== previous.contractSnapshotId ||
            hash(data.salaryHistory) !== hash(previous.data.salaryHistory) ||
            hash(JSON.parse(JSON.stringify(data.legalRules))) !== hash(previous.data.legalRules))
          throw new ConflictError('O regime ou a memória salarial difere do fecho do mês. É necessária reconciliação.');
        if (row.runId !== runIds[0] && result.lines.some(line => line.type === 'EARNING' &&
            line.code === 'BASE_SALARY' && cents(line.amount) > 0n))
          throw new ConflictError('Um fecho anterior repetiu a base. Reconcilie os fechos do mês.');
        for (const line of result.lines) {
          const amount = signedCents(line.amount);
          if (line.type === 'EARNING') earnings.set(line.code, (earnings.get(line.code) ?? 0n) + amount);
          if (line.type === 'DEDUCTION') {
            if (line.code === 'INSS_EMPLOYEE') inssEmployee += amount;
            else if (line.code === 'IRT') irt += amount;
            else other += amount;
          }
          if (line.type === 'EMPLOYER_COST' && line.code === 'INSS_EMPLOYER') inssEmployer += amount;
        }
      }
      return { runIds, lineCount, lineIds: lineIds.sort(), earnings: [...earnings].map(([code, amount]) => ({ code, amount: money(amount) }))
        .sort((a, b) => a.code.localeCompare(b.code)),
        inssEmployee: money(inssEmployee), inssEmployer: money(inssEmployer), irt: money(irt), otherDeductions: money(other) };
    });
  }

  private async carrySupplementaryAbsenceCut(
    companyId: number, originalRunId: string, employeeId: string, data: Record<string, unknown>, original: Result,
  ) {
    const current = data.absencePlan as (PayrollAbsencePlan & { records: unknown[] }) | undefined;
    if (!current) return;
    const previous = await this.transaction(companyId, async transaction => {
      const originalRun = await this.locked(companyId, originalRunId, transaction);
      return this.persistence.inputs.findOne({
        where: { companyId, runId: originalRunId, employeeId, preparationVersion: originalRun.preparationVersion }, transaction,
      });
    });
    const previousPlan = (previous?.snapshotData as PayrollInputSnapshot | undefined)?.data.absencePlan as
      (PayrollAbsencePlan & { records: unknown[] }) | undefined;
    if (previousPlan && previousPlan.month !== current.month) {
      if (current.records.length || previousPlan.records.length)
        throw new ConflictError('O complemento de faltas exige um processamento original do mesmo mês.');
      return;
    }
    if (previousPlan ? previousPlan.signature !== current.signature : current.records.length)
      throw new ConflictError('A assinatura das faltas mudou. Reconcilie o processamento original antes do complemento.');
    if (!current.minutes) return;
    const evidence = original.calculationSnapshot as { calculationTrace?: { steps?: Array<{ code: string; amount?: string }> } };
    const steps = evidence.calculationTrace?.steps ?? [];
    if (steps.some(step => step.code === 'ABSENCE_MEAL' || step.code === 'ABSENCE_TRANSPORT'))
      throw new ConflictError('A repartição do subsídio por presença exige reconciliação antes do complemento.');
    const previousCut = steps.find(step => step.code === 'ABSENCE_BASE')?.amount;
    if (previousCut === undefined) throw new ConflictError('Falta comprovar o desconto aplicado no processamento original.');
    data.absencePlan = { ...current, carriedBaseCut: previousCut };
  }

  private carryOriginalLoanDeductions(data: Record<string, unknown>, original: Result, historical: boolean) {
    const carried = validateCalculation(original.calculationSnapshot).lines.flatMap(line => {
      const reference = line.sourceReference.replace(/^loan-carried:/, '');
      return line.type === 'DEDUCTION' && signedCents(line.amount) > 0n &&
        (isAutomaticLoanReference(reference) || reference.startsWith('loan-deduction:'))
        ? [{ sourceReference: reference, amount: line.amount }] : [];
    });
    if (historical) {
      data.historicalLoanCalculation = true;
      data.automaticLoanDeductions = [];
    } else {
      const originalReferences = new Set(carried.map(line => line.sourceReference));
      if ((data.automaticLoanDeductions as PayrollLoanMovement[]).some(item => originalReferences.has(loanMovementReference(item))))
        throw new ConflictError('Um desconto salarial do original voltou a ficar por confirmar. Reconcilie o fecho.');
    }
    data.carriedLoanDeductions = carried;
  }
  async start(
    companyId: number,
    actor: number,
    runId: string,
    expectedVersion: number,
    retry = false,
  ) {
    return this.transaction(companyId, async (transaction) => {
      const run = await this.locked(companyId, runId, transaction, expectedVersion);
      if (!(retry ? ['FAILED', 'PARTIALLY_PROCESSED'] : ['VALIDATING']).includes(run.status))
        throw new ConflictError('Execution is not ready for processing.');
      if (
        await this.persistence.collections.payrollIssue.count({
          where: { companyId, runId, status: 'OPEN' },
          transaction,
        })
      )
        throw new ConflictError('Blocking validation issues exist.');
      const snapshots = await this.persistence.inputs.findAll({
        where: { companyId, runId, preparationVersion: run.preparationVersion },
        transaction,
      });
      if (snapshots.length !== run.employeeIds.length)
        throw new ConflictError('Missing validated snapshots.');
      for (let offset = 0; offset < snapshots.length; offset += 100) {
        const batchKey = `${runId}:batch:${offset / 100}`;
        if (
          !(await this.persistence.collections.payrollBatch.findOne({
            where: { companyId, key: batchKey },
            transaction,
          }))
        )
          await this.persistence.collections.payrollBatch.create(
            this.record(
              companyId,
              runId,
              batchKey,
              { totalItems: Math.min(100, snapshots.length - offset) },
              'PENDING',
            ),
            { transaction },
          );
        for (const snapshot of snapshots.slice(offset, offset + 100)) {
          const { employeeId } = snapshot;
          const key = `${runId}:${employeeId}`;
          const item = await this.persistence.collections.payrollItem.findOne({
            where: { companyId, key },
            transaction,
          });
          if (!item)
            await this.persistence.collections.payrollItem.create(
              this.record(
                companyId,
                runId,
                key,
                { snapshotId: snapshot.id, batchKey, attempts: 0, actorUserId: actor },
                'PENDING',
                employeeId,
              ),
              { transaction },
            );
          else if (retry && item.status === 'FAILED')
            await this.persistence.update(
              item,
              { status: 'PENDING', version: item.version + 1 },
              { transaction },
            );
        }
      }
      await this.persistence.runs.update(
        run,
        { status: 'PROCESSING', version: run.version + 1 },
        { transaction },
      );
      await this.event(companyId, runId, 'payroll.run.processing-started', actor, transaction);
      return run;
    });
  }
  async processItem(companyId: number, itemId: string): Promise<void> {
    const claimed = await this.transaction(companyId, async (transaction) => {
      const item = await this.persistence.collections.payrollItem.findOne({
        where: { companyId, id: itemId },
        transaction,
        forUpdate: true,
      });
      if (!item || item.status === 'COMPLETED' || item.status === 'FAILED') return null;
      const run = await this.locked(companyId, item.runId!, transaction);
      if (run.status !== 'PROCESSING') return null;
      const concurrent = await this.persistence.collections.payrollItem.findAll({
        where: { companyId, status: 'PROCESSING' },
        transaction,
      });
      const limit = Math.max(1, Math.min(8, Number(process.env.PAYROLL_TENANT_CONCURRENCY) || 2));
      if (
        concurrent.filter(
          (other) => other.id !== item.id && Number(other.data.leaseUntil) > Date.now(),
        ).length >= limit
      )
        return null;
      if (item.status === 'PROCESSING' && Number(item.data.leaseUntil) > Date.now()) return null;
      const snapshot = await this.persistence.inputs.findOne({
        where: { companyId, id: item.data.snapshotId, runId: run.id, employeeId: item.employeeId,
          preparationVersion: run.preparationVersion },
        transaction,
      });
      if (!snapshot) throw new ConflictError('Input snapshot missing.');
      const token = randomUUID();
      await this.persistence.update(
        item,
        {
          status: 'PROCESSING',
          data: {
            ...item.data,
            token,
            leaseUntil: Date.now() + 120000,
            attempts: Number(item.data.attempts) + 1,
          },
        },
        { transaction },
      );
      return {
        itemId,
        runId: run.id,
        token,
        snapshot: snapshot.snapshotData as PayrollInputSnapshot,
      };
    });
    if (!claimed) return;
    let result: ReturnType<typeof validateCalculation> | undefined;
    let errorCode: string | undefined;
    let errorMessage: string | undefined;
    try {
      const { inputSnapshotId: _id, inputHash: _hash, ...source } = claimed.snapshot;
      if (hash(source) !== claimed.snapshot.inputHash)
        throw new ConflictError('Snapshot integrity check failed.');
      if (this.sources.assertLegalRulesCurrent) {
        try {
          await this.sources.assertLegalRulesCurrent(claimed.snapshot);
        } catch (error) {
          errorCode = 'LEGAL_RULES_CHANGED';
          throw error;
        }
      }
      if (this.sources.assertMonthlySalaryCurrent) {
        try {
          await this.sources.assertMonthlySalaryCurrent(claimed.snapshot);
        } catch (error) {
          errorCode = 'SALARY_PREPARATION_CHANGED';
          throw error;
        }
      }
      if (this.sources.assertAbsencePlanCurrent) {
        try {
          await this.sources.assertAbsencePlanCurrent(claimed.snapshot);
        } catch (error) {
          errorCode = 'ABSENCE_PLAN_CHANGED';
          throw error;
        }
      }
      result = validateCalculation(await this.calculator.calculate(claimed.snapshot));
      const blocking = (result.issues as PayrollCalculationResult['issues'])?.filter(issue => issue.severity === 'BLOCKING');
      if (blocking?.length) throw new ValidationError(blocking.map(issue => issue.message).join(' '));
      if (
        result.employeeId !== claimed.snapshot.employeeId ||
        result.legalRuleSetVersion !== claimed.snapshot.legalRuleSetVersion
      )
        throw new ConflictError('Engine returned incompatible calculation identity.');
    } catch (error) {
      errorCode ??= error instanceof PayrollEngineError ? error.code : 'CALCULATION_FAILED';
      errorMessage = error instanceof AppError || error instanceof PayrollEngineError
        ? error.message : 'Não foi possível calcular esta linha. Confira as entradas e tente novamente.';
    }
    await this.transaction(companyId, async (transaction) => {
      const run = await this.locked(companyId, claimed.runId, transaction);
      const item = await this.persistence.collections.payrollItem.findOne({
        where: { companyId, id: itemId },
        transaction,
        forUpdate: true,
      });
      if (!item || item.data.token !== claimed.token || run.status !== 'PROCESSING') return;
      if (!errorCode && result) {
        try {
          await this.loans.reserve(
            companyId,
            run.id,
            claimed.snapshot,
            result,
            transaction,
            run.runType === 'SIMULATION',
          );
        } catch (error) {
          if (error instanceof AppError) {
            errorCode = 'LOAN_DEDUCTION_UNAVAILABLE';
            errorMessage = error.message;
          }
          else throw error;
        }
      }
      if (!errorCode && result) {
        const saved = await this.persistence.results.create(
          {
            id: randomUUID(),
            companyId,
            runId: run.id,
            ...result,
            calculationSnapshot: {
              ...result,
              inputSnapshotId: claimed.snapshot.inputSnapshotId,
              inputHash: claimed.snapshot.inputHash,
            },
          },
          { transaction },
        );
        await this.persistence.collections.payrollCalculation.create(
          this.record(
            companyId,
            run.id,
            `${run.id}:${item.employeeId}:${run.preparationVersion}`,
            {
              resultId: saved.id,
              ...result,
              inputSnapshotId: claimed.snapshot.inputSnapshotId,
              inputHash: claimed.snapshot.inputHash,
            },
            'COMPLETED',
            item.employeeId,
          ),
          { transaction },
        );
        for (const [index, line] of result.lines.entries())
          await this.persistence.collections.payrollLine.create(
            this.record(
              companyId,
              run.id,
              `${saved.id}:${index}`,
              { resultId: saved.id, ...line },
              'COMPLETED',
              item.employeeId,
            ),
            { transaction },
          );
        if (run.originalRunId && !claimed.snapshot.data.monthlyOpening) {
          const original = await this.persistence.results.findOne({
            where: { companyId, runId: run.originalRunId, employeeId: item.employeeId },
            transaction,
          });
          if (!original || original.currency !== result.currency)
            throw new ConflictError('Original result currency mismatch.');
          await this.persistence.collections.payrollAdjustment.create(
            this.record(
              companyId,
              run.id,
              `${run.id}:${item.employeeId}`,
              {
                originalResultId: original.id,
                resultId: saved.id,
                reason: run.reason,
                netDifference: money(cents(result.netAmount) - cents(String(original.netAmount))),
                grossDifference: money(
                  cents(result.grossAmount) - cents(String(original.grossAmount)),
                ),
              },
              'CALCULATED',
              item.employeeId,
            ),
            { transaction },
          );
        }
      }
      await this.persistence.update(
        item,
        {
          status: errorCode ? 'FAILED' : 'COMPLETED',
          data: { ...item.data, errorCode: errorCode ?? null, errorMessage: errorMessage ?? null },
        },
        { transaction },
      );
      await this.event(
        companyId,
        run.id,
        errorCode ? 'payroll.employee.failed' : 'payroll.employee.calculated',
        Number(item.data.actorUserId),
        transaction,
        { employeeId: item.employeeId, itemId: item.id, errorCode: errorCode ?? null },
      );
      const items = await this.persistence.collections.payrollItem.findAll({
        where: { companyId, runId: run.id },
        transaction,
      });
      for (const batch of await this.persistence.collections.payrollBatch.findAll({
        where: { companyId, runId: run.id },
        transaction,
      })) {
        const members = items.filter((member) => member.data.batchKey === batch.key);
        await this.persistence.update(
          batch,
          {
            status: members.every((member) => ['COMPLETED', 'FAILED'].includes(member.status))
              ? 'COMPLETED'
              : 'PROCESSING',
            data: {
              ...batch.data,
              completedItems: members.filter((member) => member.status === 'COMPLETED').length,
              failedItems: members.filter((member) => member.status === 'FAILED').length,
            },
          },
          { transaction },
        );
      }
      if (items.every((member) => ['COMPLETED', 'FAILED'].includes(member.status))) {
        const failed = items.filter((member) => member.status === 'FAILED').length;
        const target = failed ? failed === items.length ? 'FAILED' : 'PARTIALLY_PROCESSED' : 'READY_FOR_REVIEW';
        const previousStatus = run.status;
        await this.persistence.runs.update(
          run,
          {
            status: target,
            version: run.version + 1,
          },
          { transaction },
        );
        await this.event(
          companyId,
          run.id,
          failed ? 'payroll.run.processing-failed' : 'payroll.run.processing-completed',
          Number(item.data.actorUserId),
          transaction,
          { employees: items.length },
          [{ field: 'status', before: previousStatus, after: run.status }],
        );
      }
    });
  }
  private async results(companyId: number, runId: string, transaction: RecordStoreContext) {
    return this.persistence.results.findAll({
      where: { companyId, runId },
      order: [['employeeId', 'ASC']],
      transaction,
    });
  }
  private totals(results: Result[]) {
    const currencies = new Set(results.map((result) => result.currency));
    if (currencies.size !== 1) throw new ConflictError('Results must have a single currency.');
    const sum = (field: string) =>
      money(results.reduce((total, row) => total + signedCents(String(row[field])), 0n));
    const lines = results.flatMap(row =>
      (row.calculationSnapshot as { lines?: ReturnType<typeof validateCalculation>['lines'] })?.lines ?? []);
    const forCode = (code: string, type: string) => lines.filter(line => line.code === code && line.type === type)
      .reduce((total, line) => total + signedCents(line.amount), 0n);
    const employee = forCode('INSS_EMPLOYEE', 'DEDUCTION');
    const employer = forCode('INSS_EMPLOYER', 'EMPLOYER_COST');
    const irt = forCode('IRT', 'DEDUCTION');
    return {
      grossAmount: sum('grossAmount'),
      deductionsAmount: sum('deductionsAmount'),
      netAmount: sum('netAmount'),
      employerCostsAmount: sum('employerCostsAmount'),
      employeeSocialSecurity: money(employee),
      employerSocialSecurity: money(employer),
      incomeTax: money(irt),
      otherDeductions: money(signedCents(sum('deductionsAmount')) - employee - irt),
      totalEmployerCost: money(cents(sum('grossAmount')) + cents(sum('employerCostsAmount'))),
      currency: results[0].currency,
      employees: results.length,
    };
  }
  async transition(
    companyId: number,
    actor: number,
    runId: string,
    version: number,
    action: 'submit' | 'approve' | 'reject' | 'close',
    reason?: string,
  ) {
    return this.transaction(companyId, async (transaction) => {
      if (action !== 'reject') await this.persistence.lockCompany(companyId, transaction);
      const run = await this.locked(companyId, runId, transaction);
      if (action === 'approve' || action === 'close')
        await this.closingControls?.assertAdministrator(companyId, actor, transaction);
      if (action === 'close' && run.status === 'CLOSED') return run;
      if (run.version !== version) throw new ConflictError('Stale execution version.');
      const expected = {
        submit: 'READY_FOR_REVIEW',
        approve: 'SUBMITTED',
        reject: 'SUBMITTED',
        close: 'APPROVED',
      };
      if (run.status !== expected[action] && !(action === 'approve' && run.status === 'READY_FOR_REVIEW'))
        throw new ConflictError('Invalid execution transition.');
      if (run.runType === 'SIMULATION' && action !== 'submit')
        throw new ConflictError('Simulations cannot be financially approved or closed.');
      if (action === 'reject' && !reason?.trim())
        throw new ValidationError('Rejection reason required.');
      const results = await this.results(companyId, runId, transaction);
      const completed = await this.persistence.collections.payrollItem.findAll({ where: { companyId, runId }, transaction });
      if (
        results.length !== run.employeeIds.length ||
        completed.length !== run.employeeIds.length ||
        completed.some(item => item.status !== 'COMPLETED' || !run.employeeIds.includes(item.employeeId ?? '')) ||
        results.some(result => !run.employeeIds.includes(result.employeeId)) ||
        (await this.persistence.collections.payrollIssue.count({
          where: { companyId, runId, status: 'OPEN' },
          transaction,
        }))
      )
        throw new ConflictError('Incomplete execution or blocking issues.');
      const totals = this.totals(results);
      if (action === 'close') await this.closingControls?.assertFiscalIdentity(companyId, run.employeeIds, transaction);
      for (const result of results) {
        const calculation = validateCalculation(result.calculationSnapshot);
        if (action !== 'reject') this.closingControls?.assertEngineVersion(calculation.engineVersion);
        for (const field of [
          'grossAmount',
          'deductionsAmount',
          'netAmount',
          'employerCostsAmount',
        ] as const)
          if (signedCents(String(result[field])) !== signedCents(calculation[field]))
            throw new ConflictError('Stored monetary totals differ from calculation evidence.');
        const snapshot = await this.persistence.inputs.findOne({
          where: { companyId, runId, employeeId: result.employeeId, preparationVersion: run.preparationVersion },
          transaction,
        });
        const evidence = result.calculationSnapshot as Record<string, unknown>;
        if (
          !snapshot ||
          evidence.inputHash !== snapshot.inputHash ||
          evidence.inputSnapshotId !== snapshot.id
        )
          throw new ConflictError('Input evidence does not match result.');
        const input = snapshot.snapshotData as PayrollInputSnapshot;
        const { inputSnapshotId, inputHash, ...source } = input;
        if (input.companyId !== companyId || input.employeeId !== result.employeeId || input.payrollRunId !== runId ||
            inputSnapshotId !== snapshot.id || inputHash !== snapshot.inputHash || hash(source) !== inputHash ||
            calculation.legalRuleSetVersion !== input.legalRuleSetVersion)
          throw new ConflictError('A memória salarial ou a versão das regras difere do cálculo.');
        if ((action === 'approve' || action === 'close') && Array.isArray(input.data.monthClosingRunIds)) {
          const current = (await this.closedMonthRuns(companyId, run, transaction))
            .filter(previous => previous.employeeIds.includes(input.employeeId)).map(previous => previous.id);
          if (hash(current) !== hash(input.data.monthClosingRunIds))
            throw new ConflictError('Os fechos do mês mudaram. É necessário revalidar a preparação.');
        }
        if (action !== 'reject') {
          await this.sources.assertLegalRulesCurrent?.(input, transaction);
          await this.sources.assertAbsencePlanCurrent?.(input, transaction);
          if (this.closingControls && (action === 'approve' || action === 'close'))
            await this.sources.assertMonthlySalaryCurrent?.(input, transaction);
        }
        if (action === 'close' && (Array.isArray(input.data.automaticLoanDeductions) ||
            calculation.lines.some(line => line.sourceReference.startsWith('loan-deduction:')))) {
          if (!this.loans.settle) throw new ConflictError('A confirmação de empréstimos está indisponível.');
          await this.loans.settle(companyId, runId, actor, input, calculation, transaction);
        }
        if (action === 'approve') await this.loans.assertCurrent?.(companyId, runId, input, calculation, transaction);
      }
      const review = (await this.persistence.collections.payrollApproval.findAll({
        where: { companyId, runId, status: { [Op.in]: ['SUBMITTED', 'APPROVED'] } },
        transaction,
      })).filter(entry => Number(entry.data.runVersion) > run.approvalResetVersion);
      const submitter = review.find(entry => entry.status === 'SUBMITTED');
      const approvals = review.filter(entry => entry.status === 'APPROVED');
      if (
        ['approve', 'reject'].includes(action) &&
        (Number(run.createdBy) === actor || Number(submitter?.data.actorUserId) === actor)
      )
        throw new ForbiddenError('Approval requires a different operator.');
      const states = {
        submit: 'SUBMITTED',
        approve: 'APPROVED',
        reject: 'REJECTED',
        close: 'CLOSED',
      } as const;
      let target: typeof run.status = states[action];
      const initialReview = action === 'submit' || (action === 'approve' && run.status === 'READY_FOR_REVIEW');
      const activePolicy =
        initialReview
          ? await this.persistence.collections.payrollPolicy.findOne({
              where: { companyId, status: 'ACTIVE' },
              order: [['createdAt', 'DESC']],
              transaction,
            })
          : null;
      if (action === 'approve') {
        if (approvals.some((approval) => Number(approval.data.actorUserId) === actor))
          throw new ConflictError('This user has already approved the execution.');
        const required = Number(submitter?.data.requiredApprovals ?? approvals[0]?.data.requiredApprovals ??
          activePolicy?.data.requiredApprovals ?? 1);
        if (approvals.length + 1 < required) target = 'SUBMITTED';
      }
      if (action === 'close') {
        if (!approvals.length) throw new ConflictError('Approval evidence missing.');
        const data = {
          run,
          results: results.map((result) => result),
          totals,
          approvals: approvals.map((approval) => approval),
          closedBy: actor,
          closedAt: new Date().toISOString(),
        };
        await this.persistence.collections.payrollClosing.create(
          this.record(companyId, runId, runId, { ...data, closingHash: hash(data) }, 'CLOSED'),
          { transaction },
        );
      } else
        await this.persistence.collections.payrollApproval.create(
          this.record(
            companyId,
            runId,
            `${runId}:${action}:${run.version}`,
            {
              actorUserId: actor,
              reason: reason ?? null,
              runVersion: run.version,
              ...(initialReview
                ? {
                    policyId: activePolicy?.id ?? null,
                    requiredApprovals: activePolicy?.data.requiredApprovals ?? 1,
                  }
                : {}),
            },
            states[action],
          ),
          { transaction },
        );
      const { status: previousStatus, version: previousVersion } = run;
      await this.persistence.runs.update(
        run,
        { status: target, version: run.version + 1 },
        { transaction },
      );
      await this.event(
        companyId,
        runId,
        action === 'approve' && target === 'SUBMITTED'
          ? 'payroll.run.approval-recorded'
          : `payroll.run.${states[action].toLowerCase()}`,
        actor,
        transaction,
        {
          runId,
          runVersion: run.version,
          totals,
          ...(action === 'close'
            ? {
                results: results.map((result) => ({
                  id: result.id,
                  employeeId: result.employeeId,
                  currency: result.currency,
                  netAmount: result.netAmount,
                  calculationSnapshot: result.calculationSnapshot,
                })),
              }
            : {}),
        },
        [{ field: 'status', before: previousStatus, after: run.status },
          { field: 'version', before: previousVersion, after: run.version }],
      );
      return run;
    });
  }

  async annul(companyId: number, actor: number, runId: string, version: number, reason: string) {
    const explanation = reason.trim();
    if (!explanation || explanation.length > 1000) throw new ValidationError('Indique o motivo da anulação.');
    const controls = this.closingControls;
    if (!controls || !this.loans.reverseClosing) throw new ConflictError('A reconciliação do fecho está indisponível.');
    return this.transaction(companyId, async transaction => {
      await this.persistence.lockCompany(companyId, transaction);
      await controls.assertAdministrator(companyId, actor, transaction);
      const run = await this.locked(companyId, runId, transaction);
      const annulments = this.persistence.collections.payrollAnnulment;
      if (run.status === 'ANNULLED') {
        const existing = await annulments.findOne({ where: { companyId, runId }, transaction });
        if (existing?.data.reason === explanation) return existing;
      }
      if (run.version !== version || run.status !== 'CLOSED')
        throw new ConflictError('A anulação exige a versão actual de um processamento fechado.');
      const dependents = await this.persistence.runs.findAll({
        where: { companyId, status: { [Op.notIn]: ['ANNULLED', 'CANCELLED', 'REJECTED'] }, [Op.or]: [
          { originalRunId: runId },
          { year: run.year, month: run.month, sequence: { [Op.gte]: run.sequence + 1 },
            runType: { [Op.in]: ['REGULAR', 'SUPPLEMENTARY', 'OFF_CYCLE'] } },
        ] }, transaction,
      });
      if (dependents.some(other => other.employeeIds.some(id => run.employeeIds.includes(id))))
        throw new ConflictError('Anule primeiro os complementos posteriores do mês.');
      const closing = await this.persistence.collections.payrollClosing.findOne({ where: { companyId, runId }, transaction });
      const results = await this.results(companyId, runId, transaction);
      if (!closing || !results.length || results.length !== run.employeeIds.length)
        throw new ConflictError('Falta a memória completa do fecho para reconciliar.');
      const lines = results.flatMap(result => validateCalculation(result.calculationSnapshot).lines);
      const payments = await controls.reconcilePayments(companyId, results.map(result => result.id), transaction);
      const loanRepaymentIds = await this.loans.reverseClosing!(companyId, runId, actor, explanation, lines, transaction);
      const data = { closingId: closing.id, closingHash: closing.data.closingHash, reason: explanation,
        actorUserId: actor, annulledAt: new Date().toISOString(), payments, loanRepaymentIds, priorVersion: run.version };
      const record = await annulments.create(this.record(companyId, runId, runId,
        { ...data, annulmentHash: hash(data) }, 'ANNULLED'), { transaction });
      await this.persistence.runs.update(run, { status: 'ANNULLED', version: run.version + 1 }, { transaction });
      await this.event(companyId, runId, 'payroll.run.annulled', actor, transaction, { ...data, annulmentId: record.id },
        [{ field: 'status', before: 'CLOSED', after: 'ANNULLED' }]);
      return record;
    });
  }
  async preparePayments(companyId: number, actor: number, runId: string, version: number) {
    return this.transaction(companyId, async (transaction) => {
      const run = await this.locked(companyId, runId, transaction, version);
      if (run.status !== 'CLOSED' || run.runType === 'SIMULATION')
        throw new ConflictError('Only closed financial executions can prepare payments.');
      for (const result of await this.results(companyId, runId, transaction)) {
        const key = String(result.id);
        const adjustment = await this.persistence.collections.payrollAdjustment.findOne({
          where: { companyId, runId, employeeId: String(result.employeeId) },
          transaction,
        });
        const amount = String(adjustment?.data.netDifference ?? result.netAmount);
        if (amount.startsWith('-'))
          throw new ConflictError(
            'Negative regularization requires recovery authorization; automatic payment preparation is blocked.',
          );
        if (
          !(await this.persistence.collections.payrollInstruction.findOne({
            where: { companyId, key },
            transaction,
          }))
        )
          await this.persistence.collections.payrollInstruction.create(
            this.record(
              companyId,
              runId,
              key,
              {
                resultId: key,
                amount,
                currency: result.currency,
                reference: `payroll-${key}`,
              },
              'PREPARED',
              result.employeeId,
            ),
            { transaction },
          );
      }
      if (
        !(await this.persistence.outbox.findOne({
          where: {
            companyId,
            aggregateId: runId,
            eventType: 'payroll.payment-instructions.prepared',
          },
          transaction,
        }))
      )
        await this.event(
          companyId,
          runId,
          'payroll.payment-instructions.prepared',
          actor,
          transaction,
          {
            instructions: (
              await this.persistence.collections.payrollInstruction.findAll({
                where: { companyId, runId },
                transaction,
              })
            ).map((instruction) => instruction),
          },
        );
      return this.persistence.collections.payrollInstruction.findAll({
        where: { companyId, runId },
        transaction,
      });
    });
  }
  policy(companyId: number, actor: number, input?: { code: string; requiredApprovals: number }) {
    return this.transaction(companyId, async (transaction) => {
      if (!input)
        return this.persistence.collections.payrollPolicy.findAll({
          where: { companyId },
          order: [['createdAt', 'DESC']],
          transaction,
        });
      const previous = await this.persistence.collections.payrollPolicy.findOne({
        where: { companyId, status: 'ACTIVE' },
        transaction,
      });
      if (previous)
        await this.persistence.update(previous, { status: 'SUPERSEDED' }, { transaction });
      const record = await this.persistence.collections.payrollPolicy.create(
        this.record(companyId, null, randomUUID(), { ...input, actorUserId: actor }, 'ACTIVE'),
        { transaction },
      );
      await this.event(companyId, record.id, 'payroll.policy.created', actor, transaction);
      return record;
    });
  }
  requestExport(
    companyId: number,
    actor: number,
    runId: string,
    format: 'PDF' | 'XLSX',
    idempotencyKey: string,
    fitToOnePage = false,
  ) {
    return this.transaction(companyId, async (transaction) => {
      const run = await this.locked(companyId, runId, transaction);
      if (this.documents && (run.status !== 'CLOSED' || run.runType === 'SIMULATION'))
        throw new ConflictError('A exportação definitiva exige um processamento financeiro fechado.');
      const key = `export:${idempotencyKey}`;
      const existing = await this.persistence.collections.payrollExport.findOne({
        where: { companyId, key },
        transaction,
      });
      if (existing) {
        if (
          existing.runId !== runId ||
          existing.data.format !== format ||
          existing.data.actorUserId !== actor || Boolean(existing.data.fitToOnePage) !== fitToOnePage
        )
          throw new ConflictError('Export idempotency key mismatch.');
        return { id: existing.id, status: existing.status };
      }
      const record = await this.persistence.collections.payrollExport.create(
        this.record(companyId, runId, key, { format, actorUserId: actor, fitToOnePage }, 'PENDING'),
        { transaction },
      );
      return { id: record.id, status: record.status };
    });
  }
  async buildExport(companyId: number, exportId: string) {
    return this.transaction(companyId, async (transaction) => {
      const record = await this.persistence.collections.payrollExport.findOne({
        where: { companyId, id: exportId },
        transaction,
        forUpdate: true,
      });
      if (!record || record.status !== 'PENDING') return;
      const format = String(record.data.format);
      const fit = record.data.fitToOnePage === true;
      let buffer: Buffer;
      try {
        buffer = await this.renderExport(companyId, record.runId!, format, fit, transaction);
      } catch (error) {
        if (!(error instanceof AppError)) throw error;
        await this.persistence.update(record, { status: 'FAILED',
          data: { ...record.data, error: error.message } }, { transaction });
        return;
      }
      await this.persistence.update(
        record,
        {
          status: 'COMPLETED',
          data: {
            ...record.data,
            content: buffer.toString('base64'),
            expiresAt: Date.now() + 86400000,
          },
        },
        { transaction },
      );
    });
  }
  private async renderExport(companyId: number, runId: string, format: string, fitToOnePage: boolean, transaction: RecordStoreContext) {
      const rows = this.documents ? await this.documents.sheet(companyId, runId, transaction) : [
        ['Employee', 'Currency', 'Gross', 'Deductions', 'Net', 'Employer costs'],
        ...(await this.results(companyId, runId, transaction)).map((result) =>
          [
            'employeeId',
            'currency',
            'grossAmount',
            'deductionsAmount',
            'netAmount',
            'employerCostsAmount',
          ].map((field) => String(result[field])),
        ),
      ];
      return format === 'PDF' ? this.renderer.pdf(rows, { fitToOnePage }) : this.renderer.xlsx(rows);
  }
  downloadExport(companyId: number, exportId: string) {
    return this.transaction(companyId, async (transaction) => {
      const record = await this.persistence.collections.payrollExport.findOne({
        where: { companyId, id: exportId },
        transaction,
      });
      if (!record) throw new NotFoundError('Payroll export');
      if (record.status === 'FAILED') throw new ConflictError(String(record.data.error ?? 'O documento falhou a reconciliação.'));
      if (record.status !== 'COMPLETED' || Number(record.data.expiresAt) < Date.now())
        throw new ConflictError('Export is pending or expired.');
      return {
        buffer: this.documents ? await this.renderExport(companyId, record.runId!, String(record.data.format),
          record.data.fitToOnePage === true, transaction) : Buffer.from(String(record.data.content), 'base64'),
        format: record.data.format,
      };
    });
  }
  async comparison(companyId: number, runId: string, otherRunId: string) {
    const current = (await this.query(companyId, runId, 'results')) as Result[];
    const previous = (await this.query(companyId, otherRunId, 'results')) as Result[];
    return current.map((result) => {
      const original = previous.find((row) => row.employeeId === result.employeeId);
      if (original && original.currency !== result.currency)
        throw new ConflictError('Cannot compare different currencies.');
      return {
        employeeId: result.employeeId,
        currency: result.currency,
        netDifference: money(
          cents(String(result.netAmount)) - (original ? cents(String(original.netAmount)) : 0n),
        ),
      };
    });
  }
  report(companyId: number, periodId: string, type: string) {
    return this.transaction(companyId, async (transaction) => {
      const runs = await this.persistence.runs.findAll({
        where: { companyId, periodId, status: 'CLOSED' },
        transaction,
      });
      const data = [];
      for (const run of runs) {
        const results = await this.results(companyId, run.id, transaction);
        if (type === 'summary')
          data.push({ runId: run.id, runType: run.runType, ...this.totals(results) });
        else {
          const lines = await this.persistence.collections.payrollLine.findAll({
            where: { companyId, runId: run.id },
            transaction,
          });
          data.push(
            ...lines
              .filter(
                (line) =>
                  line.data.type === (type === 'deductions' ? 'DEDUCTION' : 'EMPLOYER_COST'),
              )
              .map((line) => ({ runId: run.id, employeeId: line.employeeId, ...line.data })),
          );
        }
      }
      return data;
    });
  }
  async query(companyId: number, runId: string, resource: string, resultId?: string) {
    return this.transaction(companyId, async (transaction) => {
      const run = await this.locked(companyId, runId, transaction);
      if (resource === 'progress') {
        const items = await this.persistence.collections.payrollItem.findAll({
          where: { companyId, runId },
          transaction,
        });
        return {
          status: run.status,
          version: run.version,
          totalItems: run.employeeIds.length,
          completedItems: items.filter((item) => item.status === 'COMPLETED').length,
          failedItems: items.filter((item) => item.status === 'FAILED').length,
        };
      }
      const models: Record<string, typeof this.persistence.collections.payrollIssue> = {
        closing: this.persistence.collections.payrollClosing,
        annulment: this.persistence.collections.payrollAnnulment,
        'payment-instructions': this.persistence.collections.payrollInstruction,
        history: this.persistence.collections.payrollApproval,
      };
      if (resource === 'issues') {
        const where = { companyId, runId };
        const validation = await this.persistence.collections.payrollIssue.findAll({ where, transaction });
        const failed = await this.persistence.collections.payrollItem.findAll({ where: { ...where, status: 'FAILED' }, transaction });
        return [...validation, ...failed.map(item => ({
          id: item.id, companyId, runId, employeeId: item.employeeId, status: 'OPEN',
          data: { code: item.data.errorCode, severity: 'BLOCKING', message: item.data.errorMessage ?? 'Falha no cálculo desta linha.' },
        }))];
      }
      if (models[resource])
        return models[resource].findAll({
          where: { companyId, runId },
          order: [['createdAt', 'ASC']],
          transaction,
        });
      const results = await this.results(companyId, runId, transaction);
      if (resource === 'summary') {
        if (!['READY_FOR_REVIEW', 'SUBMITTED', 'APPROVED', 'CLOSED', 'ANNULLED'].includes(run.status) ||
            results.length !== run.employeeIds.length)
          return { employees: run.employeeIds.length, calculatedEmployees: results.length, totals: null };
        return this.totals(results);
      }
      if (resultId) {
        const result = results.find((row) => row.id === resultId);
        if (!result) throw new NotFoundError('Payroll result');
        return resource === 'explanation' ? result.calculationSnapshot : result;
      }
      return results;
    });
  }
}
