import { Request } from 'express';
import { z } from 'zod';
import { AppError } from '../../../../shared/errors/app.error';
import { SimulateSamplePayrollUseCase } from '../../application/use-cases/simulate-sample-payroll.use-case';
import { PayrollEngineError } from '../../domain/errors/payroll-engine.error';
import { AO_2026_ENGINE, ao2026Definition, monthlyCode, payrollRegimes } from '../../domain/rules/ao-2026';
import { CalculatePayrollUseCase } from '../../application/use-cases/calculate-payroll.use-case';
import { sha256 } from '../../domain/services/hash.service';
import { calculateDaytimeOvertime } from '../../domain/calculators/daytime-overtime.calculator';
import type { PayrollEngineInput } from '../../domain/contracts/payroll-engine.contract';

const sampleAmount = z.string().max(23).regex(/^(0|[1-9]\d{0,11})(?:\.\d{1,6})?$/);
const sampleSchema = z.object({
  month: z.string().regex(/^20\d{2}-(0[1-9]|1[0-2])$/),
  baseSalary: sampleAmount,
  allowance: sampleAmount,
  annualAllowance: sampleAmount,
  deduction: sampleAmount,
  deductionAuthorized: z.boolean(),
  rounding: z.enum(['HALF_UP', 'HALF_EVEN', 'DOWN', 'UP']),
}).strict();

const simulator = new SimulateSamplePayrollUseCase();
const monthlySimulator = new CalculatePayrollUseCase();
export const monthlyAmount = z.string().regex(/^(0|[1-9]\d{0,11})(\.\d{1,2})?$/);
export const monthlyRubrics = z.array(z.object({
  id: z.string().uuid(), code: z.string().trim().min(1).max(100), amount: monthlyAmount,
  evidence: z.string().trim().max(1000).optional(),
}).strict()).max(200);
const monthlySchema = z.object({
  month: z.string().regex(/^2026-(0[1-9]|1[0-2])$/),
  baseSalary: monthlyAmount, regime: z.enum(payrollRegimes),
  rubrics: monthlyRubrics.default([]),
}).strict();

export async function simulateSamplePayroll(req: Request, companyId: number) {
  try {
    if (req.body?.regime === undefined) return simulator.execute(companyId, sampleSchema.parse(req.body));
    const scenario = monthlySchema.parse(req.body);
    const lastDay = new Date(Date.UTC(2026, Number(scenario.month.slice(5)), 0)).getUTCDate();
    const period = { startDate: `${scenario.month}-01`, endDate: `${scenario.month}-${lastDay}` };
    const input: Omit<PayrollEngineInput, 'inputHash'> = {
      tenantId: companyId, employeeId: 'simulation', payrollRunId: 'simulation',
      period, currency: 'AOA', engineVersion: AO_2026_ENGINE, simulation: true, regime: scenario.regime,
      legalRules: { ...ao2026Definition, compatibility: { engineVersions: [AO_2026_ENGINE] },
        ruleSetId: 'SIMULATION-AO-2026', version: AO_2026_ENGINE, status: 'PUBLISHED', jurisdiction: 'AO',
        effectiveFrom: '2026-01-01', effectiveTo: '2026-12-31', sourceReference: 'simulation:ao-2026' },
      segments: [{
        ...period, baseSalary: scenario.baseSalary,
        components: scenario.rubrics.map(item => ({
          ...item, sourceReference: item.id,
          kind: monthlyCode(item.code) === 'VOLUNTARY_DEDUCTION' ? 'DEDUCTION' : 'EARNING',
        })),
      }],
    };
    return monthlySimulator.simulate({ ...input, inputHash: sha256(input) });
  } catch (error) {
    if (error instanceof PayrollEngineError) throw new AppError(error.message, 422, error.code);
    throw error;
  }
}

export async function estimateDaytimeOvertime(req: Request) {
  const input = z.object({
    baseSalary: monthlyAmount, weeklyHours: z.string().max(12), monthlyMinutes: z.number().int().nonnegative().safe(),
  }).strict().parse(req.body);
  try {
    return calculateDaytimeOvertime(input.baseSalary, input.weeklyHours, input.monthlyMinutes);
  } catch (error) {
    if (error instanceof PayrollEngineError) throw new AppError(error.message, 422, error.code);
    throw error;
  }
}
