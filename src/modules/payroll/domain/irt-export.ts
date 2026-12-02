import { ConflictError } from '../../../shared/errors/app.error';
import { payrollEarningRubrics, reconcileMonthlyPayroll, type MonthlyPayrollEntry } from './monthly-payroll-export';
import { money } from './payroll-result';

export type IrtModel = 'DETAILED' | 'SIMPLIFIED';
export const irtFirstRow = 5;
export const irtLastRow = 1005;
const fiscalNif = /^[A-Z0-9]{9,14}$/;
const insNumber = /^(?!0+$)\d{1,11}$/;

const commonFields = ['name', 'nif', 'inss', 'province', 'municipality', 'gross', 'inssBase', 'inssEmployee',
  'irtBase', 'irt'] as const;
export const irtFields = {
  DETAILED: [...commonFields, 'originalBase', 'baseCut', 'mealExcess', 'transportExcess', ...payrollEarningRubrics],
  SIMPLIFIED: [...commonFields, 'effectiveBase', 'exemptBenefits', 'otherTaxable'],
} as const;
export const irtModelFlags = {
  DETAILED: ['manualExcess', 'manualInss'],
  SIMPLIFIED: ['inssExempt', 'irtExempt'],
} as const;
export type IrtRow = Record<typeof irtFields[IrtModel][number] | typeof irtModelFlags[IrtModel][number], string>;

export function consolidateIrt(companyNif: string, entries: MonthlyPayrollEntry[], model: IrtModel): IrtRow[] {
  if (!fiscalNif.test(companyNif)) throw new ConflictError('NIF da empresa inválido para o mapa IRT.');
  const workers = new Set(entries.map(entry => entry.employeeId)).size;
  if (!workers || workers > irtLastRow - irtFirstRow + 1)
    throw new ConflictError('O modelo IRT admite entre 1 e 1.001 trabalhadores por mês.');
  return reconcileMonthlyPayroll(entries).map(employee => {
    const { fiscal, regime, gross, employeeInss, irt, earnings } = employee;
    if (fiscal.companyNif !== companyNif || !fiscalNif.test(fiscal.nif) || !insNumber.test(fiscal.inss) ||
        !fiscal.province || !fiscal.municipality || !employee.name.trim())
      throw new ConflictError(`Trabalhador ${employee.employeeId}. Identificação fiscal ou localização incompleta ou inválida para o mapa IRT.`);
    if (model === 'SIMPLIFIED' && regime !== 'GENERAL')
      throw new ConflictError(`Trabalhador ${employee.employeeId}. O modelo simplificado exige regime geral.`);
    const amount = (code: string) => earnings.get(code) ?? 0n;
    const excess = (value: bigint) => value > 3_000_000n ? value - 3_000_000n : 0n;
    const exempt = amount('MEAL') + amount('TRANSPORT') - excess(amount('MEAL')) - excess(amount('TRANSPORT'));
    return {
      name: employee.name, nif: fiscal.nif, inss: fiscal.inss,
      province: fiscal.province, municipality: fiscal.municipality,
      ...Object.fromEntries(payrollEarningRubrics.map(code => [code, money(amount(code))])),
      originalBase: money(employee.originalBase), baseCut: money(employee.baseCut), effectiveBase: money(amount('BASE_SALARY')),
      mealExcess: money(excess(amount('MEAL'))), transportExcess: money(excess(amount('TRANSPORT'))),
      exemptBenefits: money(exempt), otherTaxable: money(gross - amount('BASE_SALARY') - exempt),
      gross: money(gross), inssBase: employee.inssBase, inssEmployee: money(employeeInss), irtBase: employee.irtBase, irt: money(irt),
      manualExcess: 'S', manualInss: regime === 'GENERAL' ? 'N' : 'S',
      inssExempt: 'N', irtExempt: 'N',
    } as IrtRow;
  });
}
