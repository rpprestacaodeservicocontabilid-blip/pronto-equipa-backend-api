import {
  PayrollCalculatorPort as PayrollWorkflowCalculatorPort,
  PayrollInputSnapshot,
  PayrollCalculationResult,
} from '../../../payroll/application/ports/payroll-calculator.port';
import { PayrollEngineError } from '../../domain/errors/payroll-engine.error';
import {
  PayrollEngineInput,
  PayrollLegalRuleSet,
  PAYROLL_ENGINE_VERSION,
} from '../../domain/contracts/payroll-engine.contract';

import { PayrollCalculatorPort } from '../../domain/contracts/payroll-engine.contract';
import { CalculatePayrollUseCase } from '../../application/use-cases/calculate-payroll.use-case';
import { hashCalculationInput } from '../../domain/services/hash.service';
import { isChristmas } from '../../../salary-structure/domain/recurring-allowance';
import { loanMovementReference, PayrollLoanMovement } from '../../../loans/domain/payroll-loan-movement';
import { AO_2026_ENGINE, type PayrollRegime } from '../../domain/rules/ao-2026';
import type { MonthlyRubric } from '../../../payroll/domain/payroll-preparation';

const record = (value: unknown, name: string): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new PayrollEngineError(`Invalid ${name} snapshot.`, 'INVALID_INPUT');
  return value as Record<string, unknown>;
};

const text = (value: unknown, name: string): string => {
  if (typeof value !== 'string' || !value.trim())
    throw new PayrollEngineError(`Missing ${name}.`, 'INVALID_INPUT');
  return value;
};

export class PayrollCalculatorAdapter implements PayrollWorkflowCalculatorPort {
  constructor(
    private readonly engine: PayrollCalculatorPort = new CalculatePayrollUseCase(),
    private readonly engineVersion = PAYROLL_ENGINE_VERSION,
    private readonly requireMonthlyProfile = false,
  ) {}

  async calculate(snapshot: PayrollInputSnapshot): Promise<PayrollCalculationResult> {
    const data = record(snapshot.data, 'payroll input');
    const engineData = data.engineInput ? record(data.engineInput, 'engine input') : {};
    const legal = record(
      engineData.legalRules ?? data.legalRules,
      'legal rules',
    ) as unknown as PayrollLegalRuleSet;
    const monthlyOpening = data.monthlyOpening as PayrollEngineInput['monthlyOpening'];
    const profile = legal.payrollProfile === AO_2026_ENGINE;
    if (this.requireMonthlyProfile && !profile)
      throw new PayrollEngineError('Revalide o processamento com as regras mensais de 2026 publicadas.', 'INVALID_RULE_SET');
    const version = profile ? AO_2026_ENGINE : this.engineVersion;
    const salarySegments = Array.isArray(engineData.segments) && !profile
      ? (engineData.segments as PayrollEngineInput['segments'])
      : this.resolveSalarySegments(data, Boolean(monthlyOpening));
    const christmas = data.christmas as PayrollEngineInput['christmas'] | null | undefined;
    const rubrics = (data.monthlyRubrics as MonthlyRubric[] | undefined) ?? [];
    if (rubrics.length && !profile)
      throw new PayrollEngineError('As rubricas manuais exigem o perfil mensal de 2026.', 'INVALID_RULE_SET');
    const segments = salarySegments.map((segment, index) => ({
      ...segment,
      components: [
        ...segment.components.filter(component => !christmas || !isChristmas(component.code)),
        ...(index === 0 ? rubrics.map(item => ({
          code: item.code, amount: item.amount, evidence: item.evidence, sourceReference: `monthly-rubric:${item.id}`,
          kind: item.code === 'VOLUNTARY_DEDUCTION' ? 'DEDUCTION' as const : 'EARNING' as const,
        })) : []),
      ],
    }));
    const currency = String(engineData.currency ?? (monthlyOpening ? 'AOA' : this.resolveCurrency(data)));
    if (currency !== 'AOA')
      throw new PayrollEngineError(
        'Payroll engine only accepts AOA calculation snapshots.',
        'INVALID_CURRENCY',
      );
    if (engineData.engineVersion !== undefined && engineData.engineVersion !== version)
      throw new PayrollEngineError(
        'The engine version pinned to this snapshot differs from the available engine.',
        'ENGINE_VERSION_MISMATCH',
      );
    const payload: Omit<PayrollEngineInput, 'inputHash' | 'calculationInputHash'> = {
      tenantId: snapshot.companyId,
      employeeId: snapshot.employeeId,
      payrollRunId: snapshot.payrollRunId,
      period: snapshot.period,
      currency: 'AOA',
      engineVersion: version,
      legalRules: legal,
      expectedLegalRuleSetVersion: snapshot.legalRuleSetVersion,
      segments,
      ...(profile ? {
        regime: data.payrollRegime as PayrollRegime,
        ...(typeof data.baseReference === 'string' ? { baseReference: data.baseReference } : {}),
        ...(data.runType === 'SIMULATION' ? { simulation: true as const } : {}),
      } : {}),
      ...(Array.isArray(data.monthClosingRunIds) ? { fullMonth: true as const } : {}),
      ...(monthlyOpening ? { monthlyOpening } : {}),
      ...(christmas ? { christmas } : {}),
      ...(engineData.attendance || data.absencePlan ? { attendance: {
        ...(engineData.attendance as PayrollEngineInput['attendance']),
        ...(data.absencePlan ? { absencePlan: data.absencePlan as NonNullable<PayrollEngineInput['attendance']>['absencePlan'] } : {}),
      } } : {}),
      deductions: [
        ...((engineData.deductions as PayrollEngineInput['deductions']) ?? []),
        ...this.resolveLoanDeductions(data),
      ],
      ...(Array.isArray(engineData.leave)
        ? { leave: engineData.leave as PayrollEngineInput['leave'] }
        : {}),
    };
    const result = this.engine.calculate({
      ...payload,
      inputHash: snapshot.inputHash,
      calculationInputHash: hashCalculationInput(payload),
    });
    return {
      employeeId: result.employeeId,
      grossAmount: result.grossAmount,
      deductionsAmount: result.totalDeductions,
      netAmount: result.netAmount,
      employerCostsAmount: result.employerCostsAmount,
      currency: result.currency,
      engineVersion: result.trace.engineVersion,
      legalRuleSetVersion: result.trace.legalRuleSetVersion,
      calculationTraceId: result.trace.calculationTraceId,
      issues: result.issues,
      calculationTrace: result.trace as unknown as Record<string, unknown>,
      lines: result.lines,
      ...(result.monthly ? { monthly: result.monthly } : {}),
      ...(profile ? {
        contributionBase: result.contributionBase, taxableAmount: result.taxableAmount,
        employeeSocialSecurity: result.employeeSocialSecurity, employerSocialSecurity: result.employerSocialSecurity,
        incomeTax: result.incomeTax, otherDeductions: result.otherDeductions, totalEmployerCost: result.totalEmployerCost,
      } : {}),
      ...(result.simulation ? { simulation: result.simulation } : {}),
    };
  }

  private resolveSalarySegments(data: Record<string, unknown>, complement: boolean): PayrollEngineInput['segments'] {
    if (!Array.isArray(data.segments))
      throw new PayrollEngineError('Salary history segments are missing.', 'MISSING_SALARY');
    return data.segments.map((item) => {
      const segment = record(item, 'salary segment');
      const salary = record(segment.salary, 'salary');
      const resolved = salary.resolvedComponents;
      if (!Array.isArray(resolved))
        throw new PayrollEngineError('Resolved salary components are missing.', 'MISSING_SALARY');
      let baseSalary: string | undefined;
      const components: PayrollEngineInput['segments'][number]['components'] = [];
      for (const raw of resolved) {
        const component = record(raw, 'salary component');
        const code = text(component.code, 'component code');
        const amount = text(component.amount, 'component amount');
        const type = String(component.type ?? '').toUpperCase();
        const frequency = String(component.frequency ?? 'MONTHLY').toUpperCase();
        if (!['MONTHLY', 'WEEKLY', 'BIWEEKLY', 'ANNUAL', 'ONE_TIME'].includes(frequency))
          throw new PayrollEngineError(
            'Unsupported salary component frequency.',
            'INVALID_COMPONENT_FREQUENCY',
          );
        if (component.currency !== 'AOA')
          throw new PayrollEngineError('Every salary component must use AOA.', 'INVALID_CURRENCY');
        if (type === 'BASE_SALARY' || code === 'BASE_SALARY') {
          baseSalary = amount;
          continue;
        }
        const sourceReference = String(
          component.sourceReference ??
            component.componentVersionId ??
            component.sourceVersionId ??
            `salary:${code}`,
        );
        components.push({
          code,
          amount,
          kind: type === 'DEDUCTION' ? 'DEDUCTION' : 'EARNING',
          sourceReference,
          ...(typeof component.evidence === 'string' ? { evidence: component.evidence } : {}),
          frequency:
            frequency as PayrollEngineInput['segments'][number]['components'][number]['frequency'],
        });
      }
      if (!baseSalary && !complement)
        throw new PayrollEngineError(
          'Base salary is missing from the resolved salary snapshot.',
          'MISSING_SALARY',
        );
      return {
        startDate: text(segment.startDate, 'salary segment start date'),
        endDate: text(segment.endDate, 'salary segment end date'),
        baseSalary: baseSalary ?? '0.00',
        components,
      };
    });
  }

  private resolveCurrency(data: Record<string, unknown>): string {
    if (Array.isArray(data.segments)) {
      const segment = record(data.segments[0], 'salary segment');
      const salary = record(segment.salary, 'salary');
      const resolved = Array.isArray(salary.resolvedComponents) ? salary.resolvedComponents : [];
      const base = resolved
        .map((item) => record(item, 'salary component'))
        .find((item) => item.type === 'BASE_SALARY');
      if (base && typeof base.currency === 'string') return base.currency;
      if (typeof salary.currency === 'string') return salary.currency;
    }
    const engineInput = data.engineInput ? record(data.engineInput, 'engine input') : {};
    if (typeof engineInput.currency === 'string') return engineInput.currency;
    throw new PayrollEngineError(
      'Currency is not present in the salary snapshot.',
      'INVALID_CURRENCY',
    );
  }

  private resolveLoanDeductions(
    data: Record<string, unknown>,
  ): NonNullable<PayrollEngineInput['deductions']> {
    if (Array.isArray(data.automaticLoanDeductions)) {
      const movements = data.automaticLoanDeductions as PayrollLoanMovement[];
      const carried = Array.isArray(data.carriedLoanDeductions)
        ? data.carriedLoanDeductions as Array<{ sourceReference: string; amount: string }> : [];
      return [
        ...movements.map(item => ({ code: `LOAN_${item.kind}_${item.id}`, requestedAmount: item.amount,
          priority: 100, sourceReference: loanMovementReference(item), authorized: true, category: 'LOAN', exact: true })),
        ...carried.map(item => ({ code: `LOAN_CARRIED_${item.sourceReference}`, requestedAmount: item.amount,
          priority: 100, sourceReference: `loan-carried:${item.sourceReference}`, authorized: true, category: 'LOAN', exact: true })),
      ];
    }
    if (!Array.isArray(data.loanDeductions)) return [];
    return data.loanDeductions.map((item) => {
      const deduction = record(item, 'loan deduction');
      return {
        code: `LOAN_${text(deduction.id, 'loan deduction identifier')}`,
        requestedAmount: text(deduction.requestedAmount, 'loan deduction amount'),
        priority: Number.isInteger(deduction.priority) ? Number(deduction.priority) : 100,
        sourceReference: `loan-deduction:${String(deduction.id)}`,
        authorized:
          deduction.status === 'REQUESTED' &&
          (deduction.payrollRunId == null || deduction.payrollRunId === data.payrollRunId),
        category: 'LOAN',
      };
    });
  }
}
