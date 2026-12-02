import { randomUUID } from 'node:crypto';
import { ConflictError, NotFoundError, ValidationError } from '../../../../shared/errors/app.error';
import { RecordFilter as Op, RecordStoreContext } from '../../../../shared/application/ports/record-store.port';
import { suggestChristmasMonths } from '../../domain/annual-complement';
import { cents, hash } from '../../domain/payroll-result';
import { ChristmasEntryInput, PreparationData, MonthlyRubric, hasPositiveChristmas, isBaseSalary, makeChristmas,
  monthlyPreparation, salaryFromSnapshot } from '../../domain/payroll-preparation';
import { isChristmas } from '../../../salary-structure/domain/recurring-allowance';
import type { PayrollInputSnapshot } from '../ports/payroll-calculator.port';
import type { PayrollSourceReaderPort } from '../ports/payroll-integrations.port';
import type { PayrollPersistencePort, PayrollRunRecord, PayrollPeriodRecord } from '../ports/payroll-persistence.port';
import { PayrollLifecycleService } from './payroll-lifecycle.service';
import { PayrollPeriod } from '../../domain/payroll';
import { assertMonthlyRubric, monthlyCode } from '../../../payroll-engine/domain/rules/ao-2026';
import { PayrollEngineError } from '../../../payroll-engine/domain/errors/payroll-engine.error';
import type { TransactionalAuditPort } from '../../../audit/application/ports/audit-engine.ports';

export class PayrollPreparationService extends PayrollLifecycleService {
  constructor(protected readonly sources: PayrollSourceReaderPort, persistence: PayrollPersistencePort, audit?: TransactionalAuditPort) {
    super(persistence, sources.lockAbsenceInputs?.bind(sources), audit);
  }

  private async monthlyPeriod(companyId: number, id: string, transaction: RecordStoreContext) {
    const period = await this.persistence.periods.findOne({ where: { companyId, id }, transaction });
    if (!period) throw new NotFoundError('Payroll period');
    if (period.status !== 'OPEN' || !PayrollPeriod.isFullMonth(period.startDate, period.endDate))
      throw new ConflictError('Seleccione um período mensal completo e aberto.');
    return period;
  }

  protected async previouslyClosed(companyId: number, run: Pick<PayrollRunRecord, 'year' | 'month'>,
    transaction: RecordStoreContext) {
    const closed = await this.closedMonthRuns(companyId, run, transaction);
    const first = new Map<string, string>();
    for (const previous of closed)
      for (const employeeId of previous.employeeIds)
        if (!first.has(employeeId)) first.set(employeeId, previous.id);
    return first;
  }

  protected closedMonthRuns(companyId: number, run: Pick<PayrollRunRecord, 'year' | 'month'>,
    transaction: RecordStoreContext) {
    return this.persistence.runs.findAll({ where: { companyId, year: run.year, month: run.month,
      status: 'CLOSED', runType: { [Op.in]: ['REGULAR', 'SUPPLEMENTARY', 'OFF_CYCLE'] } },
    order: [['sequence', 'ASC']], transaction });
  }

  async prepareMonth(companyId: number, actor: number, periodId: string, employeeId?: string) {
    const select = (period: PayrollPeriodRecord, transaction: RecordStoreContext) => this.persistence.employeeIds({
      where: { companyId, archivedAt: null, admissionDate: { [Op.lt]: period.endDate },
        [Op.or]: [{ terminationDate: null }, { terminationDate: { [Op.gte]: period.startDate } }],
        ...(employeeId ? { id: employeeId } : {}) },
      order: [['id', 'ASC']], transaction,
    });
    const { period, selected } = await this.transaction(companyId, async transaction => {
      const period = await this.monthlyPeriod(companyId, periodId, transaction);
      return { period, selected: await select(period, transaction) };
    });
    if (!selected.length) throw new ValidationError('Nenhum trabalhador da empresa corresponde à selecção do mês.');
    if (!this.sources.prepareSalary) throw new ConflictError('Fonte da preparação salarial indisponível.');
    const salaries = new Map<string, PreparationData['salary']>();
    for (const id of selected) {
      const salary = await this.sources.prepareSalary(companyId, id, period.startDate, period.endDate, true, true);
      if (salary.employeeId !== id) throw new ConflictError('Trabalhador incompatível com a memória salarial.');
      salaries.set(id, JSON.parse(JSON.stringify(salary)));
    }
    return this.transaction(companyId, async transaction => {
      await this.persistence.lockCompany(companyId, transaction);
      const current = await this.monthlyPeriod(companyId, periodId, transaction);
      if (period.version !== current.version || hash(selected) !== hash(await select(current, transaction)))
        throw new ConflictError('O período ou a selecção mudou. Repita a preparação.');
      const year = Number(period.startDate.slice(0, 4)), month = Number(period.startDate.slice(5, 7));
      const active = await this.persistence.runs.findAll({ where: { companyId, year, month,
        status: { [Op.notIn]: ['CLOSED', 'ANNULLED', 'CANCELLED', 'REJECTED'] },
        runType: { [Op.in]: ['REGULAR', 'SUPPLEMENTARY'] } }, transaction });
      if (active.length > 1 || (active[0] && active[0].periodId !== periodId))
        throw new ConflictError('Regularize os processamentos activos existentes antes de preparar o mês.');
      let run = active[0];
      if (run) {
        this.assertEditable(run, period);
        if (run.originalRunId)
          throw new ConflictError('Conclua o complemento activo antes de alterar a selecção mensal.');
      }
      const previouslyClosed = await this.previouslyClosed(companyId, { year, month }, transaction);
      if (!run) {
        run = await this.createRunForPeriod(companyId, actor, current, {
          runType: 'REGULAR', executionScope: employeeId ? 'INDIVIDUAL' : 'COLLECTIVE',
          employeeIds: selected, originalRunId: null, reason: null,
          idempotencyKey: `monthly:${randomUUID()}`, requestHash: hash({ periodId, selected }), monthlyPreparation: true,
        }, transaction);
      }
      const entries = await this.preparationEntries(run, transaction);
      const oldSize = entries.size;
      for (const [id, salary] of salaries) if (!entries.has(id))
        entries.set(id, monthlyPreparation(salary, previouslyClosed.get(id)));
      const employeeIds = [...new Set([...run.employeeIds, ...selected])].sort();
      const executionScope = !employeeId || employeeIds.length > 1 ? 'COLLECTIVE' : run.executionScope;
      if (run.monthlyPreparation && entries.size === oldSize && executionScope === run.executionScope &&
          employeeIds.length === run.employeeIds.length)
        return this.present(run, period, entries);
      await this.persistence.runs.update(run, { employeeIds, monthlyPreparation: true,
        executionScope }, { transaction });
      await this.writePreparation(run, entries, transaction);
      await this.event(companyId, run.id, 'payroll.preparation.loaded', actor, transaction, { employees: employeeIds.length });
      return this.present(run, period, entries);
    });
  }

  async returnToDraft(companyId: number, actor: number, id: string, version: number, reason: string) {
    if (reason.trim().length < 3) throw new ValidationError('Indique um motivo com pelo menos 3 caracteres.');
    return this.transaction(companyId, async transaction => {
      await this.persistence.lockCompany(companyId, transaction);
      const run = await this.locked(companyId, id, transaction, version);
      if (!['APPROVED', 'READY_FOR_REVIEW'].includes(run.status) || (await this.periodFor(run, transaction)).status !== 'OPEN')
        throw new ConflictError('A devolução exige um processamento calculado ou aprovado num período aberto.');
      const entries = await this.preparationEntries(run, transaction);
      for (const [employeeId, entry] of entries) entries.set(employeeId, { ...entry, christmas: null });
      const previousStatus = run.status;
      await this.writePreparation(run, entries, transaction);
      await this.event(companyId, id, 'payroll.run.returned-to-draft', actor, transaction, { reason: reason.trim() },
        [{ field: 'status', before: previousStatus, after: run.status }]);
      return run;
    });
  }

  protected async locked(companyId: number, id: string, transaction: RecordStoreContext, expectedVersion?: number) {
    const run = await this.persistence.runs.findOne({ where: { companyId, id }, transaction, forUpdate: true });
    if (!run) throw new NotFoundError('Payroll execution');
    if (expectedVersion !== undefined && run.version !== expectedVersion)
      throw new ConflictError('Stale execution version.');
    return run;
  }

  protected record(companyId: number, runId: string | null, key: string, data: Record<string, unknown>,
    status = 'ACTIVE', employeeId: string | null = null) {
    return { id: randomUUID(), companyId, runId, employeeId, key, status, version: 1, data };
  }

  async getPreparation(companyId: number, id: string) {
    return this.transaction(companyId, async transaction => {
      const run = await this.locked(companyId, id, transaction);
      const period = await this.periodFor(run, transaction);
      return this.present(run, period, await this.preparationEntries(run, transaction));
    });
  }

  async preparePayroll(companyId: number, actor: number, id: string, expectedVersion: number) {
    const { run, period, salaryPeriod } = await this.transaction(companyId, async transaction => {
      const run = await this.locked(companyId, id, transaction, expectedVersion);
      const period = await this.periodFor(run, transaction);
      this.assertEditable(run, period);
      const original = run.originalRunId && ['CORRECTION', 'RETROACTIVE'].includes(run.runType)
        ? await this.persistence.runs.findOne({ where: { companyId, id: run.originalRunId }, transaction }) : null;
      const salaryPeriod = original ? await this.periodFor(original, transaction) : period;
      return { run, period, salaryPeriod };
    });
    if (!this.sources.prepareSalary) throw new ConflictError('Fonte da preparação salarial indisponível.');
    const monthly = run.monthlyPreparation || (run.runType === 'REGULAR' &&
      PayrollPeriod.isFullMonth(period.startDate, period.endDate));
    const fresh = new Map<string, PreparationData['salary']>();
    for (const employeeId of run.employeeIds) {
      const salary = await this.sources.prepareSalary(companyId, employeeId, salaryPeriod.startDate, salaryPeriod.endDate,
        true, monthly);
      if (salary.employeeId !== employeeId) throw new ConflictError('Trabalhador incompatível com a memória salarial.');
      fresh.set(employeeId, JSON.parse(JSON.stringify(salary)));
    }
    return this.transaction(companyId, async transaction => {
      await this.persistence.lockCompany(companyId, transaction);
      const current = await this.locked(companyId, id, transaction, expectedVersion);
      const currentPeriod = await this.periodFor(current, transaction);
      this.assertEditable(current, currentPeriod);
      if (period.version !== currentPeriod.version) throw new ConflictError('O período do processamento foi alterado.');
      const closed = monthly ? await this.previouslyClosed(companyId, current, transaction) : new Map<string, string>();
      const entries = new Map([...fresh].map(([employeeId, salary]) =>
        [employeeId, monthlyPreparation(salary, closed.get(employeeId))]));
      const { status, version } = current;
      await this.writePreparation(current, entries, transaction);
      await this.event(companyId, id, 'payroll.preparation.refreshed', actor, transaction, { employees: fresh.size },
        [{ field: 'status', before: status, after: current.status },
          { field: 'version', before: version, after: current.version }]);
      return this.present(current, currentPeriod, entries);
    });
  }

  async setMonthlyRubrics(companyId: number, actor: number, id: string, employeeId: string,
    expectedVersion: number, rubrics: MonthlyRubric[]) {
    const ids = new Set(rubrics.map(item => item.id));
    if (rubrics.length > 200 || ids.size !== rubrics.length)
      throw new ValidationError('Indique até 200 linhas com identificadores distintos.');
    const normalized = rubrics.map(item => {
      const code = monthlyCode(item.code);
      if (['BASE_SALARY', 'CHRISTMAS'].includes(code))
        throw new ValidationError('Use a memória salarial e o lançamento próprio de Natal.');
      try {
        if (code !== 'VOLUNTARY_DEDUCTION') assertMonthlyRubric(code, item.amount, item.evidence);
        else cents(item.amount);
      } catch (error) {
        if (error instanceof PayrollEngineError) throw new ValidationError(error.message);
        throw error;
      }
      return { ...item, code };
    });
    return this.transaction(companyId, async transaction => {
      await this.persistence.lockCompany(companyId, transaction);
      const run = await this.locked(companyId, id, transaction, expectedVersion);
      const period = await this.monthlyPeriod(companyId, run.periodId, transaction);
      this.assertEditable(run, period);
      if (!period.startDate.startsWith('2026-')) throw new ValidationError('As rubricas mensais estão limitadas a 2026.');
      const entries = await this.preparationEntries(run, transaction);
      const entry = entries.get(employeeId);
      if (!entry || !run.employeeIds.includes(employeeId)) throw new NotFoundError('Preparação do trabalhador');
      entries.set(employeeId, { ...entry, monthlyRubrics: normalized });
      await this.writePreparation(run, entries, transaction);
      const summary = (items: MonthlyRubric[]) => items.map(({ id, code, amount }) => ({ id, code, amount }));
      const previous = summary(entry.monthlyRubrics ?? []);
      const current = summary(normalized);
      await this.event(companyId, id, 'payroll.rubrics.prepared', actor, transaction, { employeeId, lines: normalized.length },
        [{ field: 'employeeId', after: employeeId }, { field: 'rubricFingerprint', before: hash(previous), after: hash(current) },
          { field: 'rubrics', before: previous, after: current }]);
      return this.present(run, period, entries);
    });
  }

  async applyChristmas(companyId: number, actor: number, id: string, input: {
    expectedVersion: number; percentage: 50 | 100; foundation?: string; items: ChristmasEntryInput[];
  }, batch: boolean) {
    const foundation = input.foundation?.trim() || null;
    if ((input.percentage !== 50 && input.percentage !== 100) || (input.percentage === 100 && (!foundation || foundation.length < 10)))
      throw new ValidationError('Seleccione 50% ou 100% e fundamente os 100% com pelo menos 10 caracteres.');
    if (foundation && foundation.length > (batch ? 200 : 1000))
      throw new ValidationError('O fundamento excede o limite de caracteres.');
    return this.transaction(companyId, async transaction => {
      await this.persistence.lockCompany(companyId, transaction);
      const run = await this.locked(companyId, id, transaction, input.expectedVersion);
      const period = await this.periodFor(run, transaction);
      this.assertEditable(run, period);
      const year = Number(period.startDate.slice(0, 4));
      if (period.startDate.slice(0, 7) !== period.endDate.slice(0, 7) || (batch && year !== 2026))
        throw new ValidationError('O Natal exige um período mensal e o lote está limitado a 2026.');
      const selected = new Set(input.items.map(item => item.employeeId));
      if (selected.size !== input.items.length || input.items.some(item => !run.employeeIds.includes(item.employeeId)) ||
          selected.size !== (batch ? run.employeeIds.length : 1))
        throw new ValidationError('Indique exactamente os trabalhadores do âmbito do lançamento, sem repetições.');
      const entries = await this.preparationEntries(run, transaction);
      if (entries.size !== run.employeeIds.length) throw new ConflictError('Carregue a preparação salarial antes de lançar o Natal.');
      const changes: Array<{ employeeId: string; before: string | null; after: string }> = [];
      for (const item of input.items) {
        const prepared = entries.get(item.employeeId);
        if (!prepared || hash(prepared) !== item.fingerprint)
          throw new ConflictError('Os dados apresentados mudaram. Volte a consultar a preparação salarial.');
        const christmas = makeChristmas(prepared, item, input.percentage, foundation, randomUUID);
        changes.push({ employeeId: item.employeeId, before: prepared.christmas?.amount ?? null, after: christmas.amount });
        entries.set(item.employeeId, { ...prepared, christmas });
      }
      if (batch) await this.assertNoChristmasInOtherRun(run, year, [...selected], transaction);
      await this.writePreparation(run, entries, transaction);
      await this.event(companyId, id, batch ? 'payroll.christmas.batch-prepared' : 'payroll.christmas.prepared',
        actor, transaction, { employees: selected.size, year, percentage: input.percentage },
        [{ field: 'christmasAmounts', after: changes }, { field: 'christmasFingerprint', after: hash(changes) }]);
      return this.present(run, period, entries);
    });
  }

  protected async preparationEntries(run: PayrollRunRecord, transaction: RecordStoreContext, useSnapshots = true) {
    const { id: runId, companyId, preparationVersion } = run;
    const rows = await this.persistence.collections.payrollPreparation.findAll({ where: { companyId, runId }, transaction });
    const entries = new Map(rows.map(row => [row.employeeId!, row.data as unknown as PreparationData]));
    if (useSnapshots && entries.size < run.employeeIds.length) {
      const snapshots = await this.persistence.inputs.findAll({ where: { companyId, runId, preparationVersion }, transaction });
      for (const snapshot of snapshots) {
        if (!entries.has(snapshot.employeeId))
          entries.set(snapshot.employeeId, salaryFromSnapshot(snapshot.snapshotData as PayrollInputSnapshot));
      }
    }
    return entries;
  }

  private async periodFor(run: PayrollRunRecord, transaction: RecordStoreContext) {
    const period = await this.persistence.periods.findOne({ where: { companyId: run.companyId, id: run.periodId }, transaction });
    if (!period) throw new NotFoundError('Payroll period');
    return period;
  }

  private assertEditable(run: PayrollRunRecord, period: PayrollPeriodRecord) {
    if (run.status === 'APPROVED') throw new ConflictError('Devolva o processamento aprovado a rascunho antes de o alterar.');
    if (!['DRAFT', 'READY_FOR_REVIEW'].includes(run.status) || period.status !== 'OPEN')
      throw new ConflictError('Só a preparação em rascunho ou calculada pode ser alterada.');
  }

  private present(run: PayrollRunRecord, period: PayrollPeriodRecord, entries: Map<string, PreparationData>) {
    const year = Number(period.startDate.slice(0, 4));
    return { id: run.id, version: run.version, status: run.status, year, month: run.month, sequence: run.sequence,
      executionScope: run.executionScope, entries: run.employeeIds.flatMap(employeeId => {
      const entry = entries.get(employeeId);
      if (!entry) return [];
      const { salary, christmas } = entry;
      const rubrics = salary.segments.flatMap(segment => segment.salary.resolvedComponents
        .filter(item => !isBaseSalary(item) && !(christmas && isChristmas(item.code)))
        .map(item => ({ ...item, startDate: segment.startDate, endDate: segment.endDate })));
      return [{
        employeeId, fingerprint: hash(entry), base: entry.priorRunId ? '0.00' : salary.salaryHistory.baseSalary || null,
        priorRunId: entry.priorRunId ?? null, issues: salary.issues ?? [],
        salarySnapshotId: salary.salarySnapshotId, contractSnapshotId: salary.contractSnapshotId,
        salaryHistory: salary.salaryHistory, rubrics: christmas ? [...rubrics, christmas] : rubrics,
        christmas, monthlyRubrics: entry.monthlyRubrics ?? [],
        suggestedMonths: suggestChristmasMonths(year, salary.employee.admissionDate, salary.employee.terminationDate),
      }];
    }) };
  }

  private async writePreparation(run: PayrollRunRecord, entries: Map<string, PreparationData>, transaction: RecordStoreContext) {
    const { companyId, id: runId } = run;
    const where = { companyId, runId };
    const store = this.persistence.collections.payrollPreparation;
    const previous = new Map((await store.findAll({ where, transaction })).map(row => [row.employeeId!, row]));
    for (const [employeeId, entry] of entries) {
      const data = { ...entry };
      const row = previous.get(employeeId);
      if (row) await store.update(row, { data, version: row.version + 1 }, { transaction });
      else await store.create(this.record(companyId, runId, `${runId}:${employeeId}`, data, 'ACTIVE', employeeId), { transaction });
    }
    const calculated = run.status === 'READY_FOR_REVIEW' || run.status === 'APPROVED';
    if (calculated) {
      await this.persistence.collections.payrollExport.updateWhere({ status: 'STALE' }, { where, transaction });
      for (const collection of ['payrollLine', 'payrollAdjustment', 'payrollItem', 'payrollBatch', 'payrollIssue'] as const)
        await this.persistence.collections[collection].destroy({ where, transaction });
      await this.persistence.results.destroy({ where, transaction });
      await this.persistence.releaseLoans({ payrollRunId: null },
        { where: { companyId, payrollRunId: runId, status: 'REQUESTED' }, transaction });
    }
    await this.persistence.runs.update(run, { status: 'DRAFT', version: run.version + 1,
      ...(calculated ? { approvalResetVersion: run.version } : {}),
      preparationVersion: run.preparationVersion + Number(calculated) }, { transaction });
  }

  private async assertNoChristmasInOtherRun(run: PayrollRunRecord, year: number, employees: string[], transaction: RecordStoreContext) {
    const { companyId } = run;
    const periods = await this.persistence.periods.findAll({ where: { companyId,
      startDate: { [Op.lte]: `${year}-12-31` }, endDate: { [Op.gte]: `${year}-01-01` } }, transaction });
    const others = await this.persistence.runs.findAll({ where: { companyId,
      periodId: { [Op.in]: periods.map(period => period.id) }, status: { [Op.notIn]: ['CANCELLED', 'ANNULLED'] }, id: { [Op.ne]: run.id } },
      transaction });
    const selected = new Set(employees);
    const relevant = others.filter(other => other.employeeIds.some(employee => selected.has(employee)));
    if (!relevant.length) return;
    const where = { companyId, runId: { [Op.in]: relevant.map(other => other.id) }, employeeId: { [Op.in]: employees } };
    const stored = await this.persistence.collections.payrollPreparation.findAll({ where, transaction });
    const prepared = new Set(stored.map(row => `${row.runId}:${row.employeeId}`));
    const currentVersions = new Map(relevant.map(other => [other.id, other.preparationVersion]));
    const inputs = await this.persistence.inputs.findAll({ where, transaction });
    const results = await this.persistence.results.findAll({ where, transaction });
    const conflict = stored.some(row => hasPositiveChristmas(row.data as unknown as PreparationData)) ||
      inputs.some(row => !prepared.has(`${row.runId}:${row.employeeId}`) && row.preparationVersion === currentVersions.get(row.runId) &&
        this.snapshotHasChristmas(row.snapshotData as PayrollInputSnapshot)) ||
      results.some(row => (row.calculationSnapshot as { lines?: Array<{ code: string; amount: string }> }).lines?.some(
        line => isChristmas(line.code) && cents(line.amount) > 0n));
    if (conflict) throw new ConflictError('Já existe Natal positivo noutro processamento não anulado do ano.');
  }

  private snapshotHasChristmas(snapshot: PayrollInputSnapshot) {
    if (!Array.isArray(snapshot.data.segments)) return false;
    if (snapshot.data.christmas) return cents(String((snapshot.data.christmas as { amount: string }).amount)) > 0n;
    return (snapshot.data.segments as PreparationData['salary']['segments']).some(segment =>
      segment.salary.resolvedComponents.some(item => isChristmas(item.code) && cents(String(item.amount)) > 0n));
  }
}
