import { ConflictError, ValidationError } from '../../../shared/errors/app.error';
import { allowanceCents, isChristmas } from '../../salary-structure/domain/recurring-allowance';
import { annualComplement } from './annual-complement';
import type { PayrollInputSnapshot } from '../application/ports/payroll-calculator.port';

export interface PayrollSalaryPreparation {
  employeeId: string;
  employee: { admissionDate: string; terminationDate: string | null };
  salarySnapshotId: string;
  contractSnapshotId: string;
  salaryHistory: Record<string, unknown> & { baseSalary: string };
  professionalHistory: Record<string, unknown>;
  issues?: string[];
  segments: Array<{
    startDate: string;
    endDate: string;
    contract: Record<string, unknown>;
    salary: Record<string, unknown> & { resolvedComponents: Array<Record<string, unknown>> };
  }>;
}

export interface ChristmasItem {
  id: string;
  code: string;
  amount: string;
  base: string;
  confirmedMonths: number;
  percentage: 50 | 100;
  foundation: string | null;
}

export interface ChristmasEntryInput {
  employeeId: string;
  fingerprint: string;
  confirmedMonths: number;
  confirmEffectiveService: true;
}

export interface PreparationData {
  salary: PayrollSalaryPreparation;
  christmas: ChristmasItem | null;
  priorRunId?: string;
  monthlyRubrics?: MonthlyRubric[];
}

export interface MonthlyRubric {
  id: string;
  code: string;
  amount: string;
  evidence?: string;
}

export const isBaseSalary = (component: Record<string, unknown>) =>
  component.type === 'BASE_SALARY' || component.code === 'BASE_SALARY';

export function monthlyPreparation(salary: PayrollSalaryPreparation, priorRunId?: string): PreparationData {
  return {
    salary: priorRunId ? { ...salary, segments: salary.segments.map(segment => ({
      ...segment, salary: { ...segment.salary, resolvedComponents: [] },
    })) } : salary,
    christmas: null,
    ...(priorRunId ? { priorRunId } : {}),
  };
}

export function civilDate(value: unknown): string {
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return String(value ?? '').slice(0, 10);
}

export function hasPositiveChristmas(preparation: PreparationData) {
  if (preparation.christmas) return allowanceCents(preparation.christmas.amount) > 0n;
  return preparation.salary.segments.some(segment => segment.salary.resolvedComponents.some(
    component => isChristmas(component.code) && allowanceCents(String(component.amount)) > 0n,
  ));
}

export function salaryFromSnapshot(snapshot: PayrollInputSnapshot): PreparationData {
  const { employee, salaryHistory, professionalHistory, segments, christmas, monthClosingRunIds } = snapshot.data;
  const person = employee as PayrollSalaryPreparation['employee'] | undefined;
  if (!person?.admissionDate || !Array.isArray(segments) || !salaryHistory || !professionalHistory)
    throw new ConflictError('A memória salarial do processamento não está disponível.');
  return { salary: {
    employeeId: snapshot.employeeId,
    employee: { admissionDate: civilDate(person.admissionDate),
      terminationDate: person.terminationDate ? civilDate(person.terminationDate) : null },
    salarySnapshotId: snapshot.salarySnapshotId, contractSnapshotId: snapshot.contractSnapshotId,
    segments: segments as PayrollSalaryPreparation['segments'],
    salaryHistory: salaryHistory as PayrollSalaryPreparation['salaryHistory'],
    professionalHistory: professionalHistory as PayrollSalaryPreparation['professionalHistory'],
  }, christmas: (christmas as ChristmasItem | null) ?? null,
  ...(Array.isArray(monthClosingRunIds) && monthClosingRunIds[0] ? { priorRunId: String(monthClosingRunIds[0]) } : {}) };
}

export function makeChristmas(
  preparation: PreparationData, input: ChristmasEntryInput,
  percentage: 50 | 100, foundation: string | null, newId: () => string,
): ChristmasItem {
  if (input.confirmEffectiveService !== true) throw new ValidationError('Confirme os meses de serviço efectivo.');
  const rubrics = new Map<string, string>();
  for (const segment of preparation.salary.segments) {
    const matching = segment.salary.resolvedComponents.filter(component => isChristmas(component.code));
    if (matching.length > 1) throw new ConflictError('Mais de uma rubrica Natal no processamento.');
    for (const item of matching) {
      const id = String(item.id ?? item.componentId ?? item.componentVersionId ?? item.code);
      rubrics.set(id, String(item.code));
    }
  }
  if (rubrics.size > 1) throw new ConflictError('Mais de uma rubrica Natal no processamento.');
  const [inherited] = rubrics;
  const base = preparation.salary.salaryHistory.baseSalary;
  return {
    id: preparation.christmas?.id ?? inherited?.[0] ?? newId(),
    code: preparation.christmas?.code ?? inherited?.[1] ?? 'CHRISTMAS',
    amount: annualComplement(base, input.confirmedMonths, percentage),
    base, confirmedMonths: input.confirmedMonths, percentage, foundation,
  };
}
