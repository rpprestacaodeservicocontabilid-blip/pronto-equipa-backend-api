import { SimulateSamplePayrollUseCase } from '../../modules/payroll-engine/application/use-cases/simulate-sample-payroll.use-case';
import { PayrollEngineInput, PayrollLegalRuleSet } from '../../modules/payroll-engine/domain/contracts/payroll-engine.contract';
import { PayrollCalculationService } from '../../modules/payroll-engine/domain/services/payroll-calculation.service';
import { sha256 } from '../../modules/payroll-engine/domain/services/hash.service';
import { Money } from '../../modules/payroll-engine/domain/value-objects/money.vo';
import { AO_2026_ENGINE, ao2026Definition, calculateAo2026FromBases } from '../../modules/payroll-engine/domain/rules/ao-2026';
import { calculateDaytimeOvertime } from '../../modules/payroll-engine/domain/calculators/daytime-overtime.calculator';
import { DecimalRate, Percentage } from '../../modules/payroll-engine/domain/value-objects/decimal-rate.vo';
import { calculateAbsenceCuts, PayrollAbsencePlan } from '../../modules/payroll-engine/domain/calculators/absence-deduction.calculator';
import { absenceExcess, confirmedMinutes, AbsenceFields } from '../../modules/attendance/domain/absence';

const scenario = {
  month: '2026-11',
  baseSalary: '100000.00',
  allowance: '7500.00',
  annualAllowance: '30000.00',
  deduction: '5000.00',
  deductionAuthorized: true,
  rounding: 'HALF_EVEN' as const,
};

describe('Payroll engine core and contracts', () => {
  test('rejects the special regime even when statutory bases are supplied directly', () => {
    const base = Money.parse('300000');
    expect(() => calculateAo2026FromBases(base, base, 'SPECIAL'))
      .toThrow(expect.objectContaining({ code: 'UNSUPPORTED_PAYROLL_REGIME' }));
  });

  test('reduces confirmed base and presence allowances together before INSS', () => {
    const period = { startDate: '2026-11-01', endDate: '2026-11-30' };
    const body: Omit<PayrollEngineInput, 'inputHash'> = {
      tenantId: 18, employeeId: 'fixture', payrollRunId: 'absence-fixture', currency: 'AOA',
      engineVersion: '1.0.1', period,
      legalRules: {
        ruleSetId: 'fixture', version: 'fixture-1', status: 'PUBLISHED', jurisdiction: 'AO',
        sourceReference: 'fixture', effectiveFrom: '2026-01-01', roundingPolicy: { mode: 'HALF_EVEN', scale: 2 },
        laborRules: { prorationBasis: 'CALENDAR_DAYS' },
        socialSecurityRules: { employeeRate: '0.03', employerRate: '0.08' },
        incomeTaxRules: { calculation: 'PROGRESSIVE', brackets: [{ from: '0', rate: '0' }] },
        deductionRules: { protectedNetAmount: '0' },
      },
      segments: [{ ...period, baseSalary: '228800.00', components: [
        { amount: '22000.00', code: 'MEAL', kind: 'EARNING', sourceReference: 'meal' },
        { amount: '5000.00', code: 'TRANSPORT', kind: 'EARNING', sourceReference: 'transport' },
      ] }],
      attendance: { absencePlan: { signature: 'a'.repeat(64), month: '2026-11', minutes: 480,
        terms: { weeklyMinutes: 2640, dailyMinutes: 480, workingDays: 22, mealPolicy: 'ATTENDANCE', transportPolicy: 'FIXED' } } },
    };
    const result = new PayrollCalculationService().calculate({ ...body, inputHash: sha256(body) });
    expect(result.grossAmount).toBe('245200.00');
    expect(result.contributionBase).toBe('245200.00');
    expect(result.trace.steps).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'ABSENCE_BASE', amount: '9600.00' }),
      expect.objectContaining({ code: 'ABSENCE_MEAL', amount: '1000.00' }),
    ]));
    const plan = body.attendance!.absencePlan!;
    expect(() => calculateAbsenceCuts({ ...plan, carriedBaseCut: '9600.00' }, body.segments, 'HALF_EVEN'))
      .toThrow('subsídio por presença exige reconciliação');
    expect(() => calculateAbsenceCuts({ ...plan, terms: { ...plan.terms!, mealPolicy: 'UNCONFIRMED' } },
      body.segments, 'HALF_EVEN')).toThrow('Confirme a política');
    expect(() => calculateAbsenceCuts({ ...plan, minutes: 481, terms: { ...plan.terms!, workingDays: 1 } },
      body.segments, 'HALF_EVEN')).toThrow('excedem os dias úteis');
    expect(() => calculateAbsenceCuts({ ...plan, minutes: 13000 }, body.segments, 'HALF_EVEN'))
      .toThrow('excede o salário base');
  });

  test('quantizes the accumulated monthly amount once and preserves a frozen cut on a complement', () => {
    const segments = [{ startDate: '2026-11-01', endDate: '2026-11-30', baseSalary: '1234.56', components: [] }];
    const plan: PayrollAbsencePlan = { signature: 'a'.repeat(64), month: '2026-11', minutes: 6,
      terms: { weeklyMinutes: 2400, dailyMinutes: 480, mealPolicy: 'FIXED', transportPolicy: 'FIXED' } };
    expect(calculateAbsenceCuts({ ...plan, minutes: 3 }, segments, 'HALF_UP')[0].amount.toString()).toBe('0.36');
    expect(calculateAbsenceCuts(plan, segments, 'HALF_UP')[0].amount.toString()).toBe('0.71');
    expect(calculateAbsenceCuts({ ...plan, carriedBaseCut: '0.71' }, [{ ...segments[0], baseSalary: '1400.00' }],
      'HALF_UP')[0].amount.toString()).toBe('0.71');
  });

  test('converts whole minutes and counts only completed absence days for alerts', () => {
    const row: AbsenceFields = { reason: 'Motivo de teste', startDate: '2026-11-02', endDate: '2026-11-02',
      duration: '8', unit: 'HOURS', qualification: 'UNJUSTIFIED', effect: 'LOSS', attachmentIds: [] };
    const terms = { weeklyMinutes: 2640, dailyMinutes: 480, mealPolicy: 'FIXED', transportPolicy: 'FIXED' } as const;
    expect(confirmedMinutes(row, terms)).toBe(480);
    expect(confirmedMinutes({ ...row, unit: 'DAYS', duration: '0.5' }, terms)).toBe(240);
    expect(() => confirmedMinutes({ ...row, duration: '0.016' }, terms)).toThrow('minutos inteiros');
    expect(() => confirmedMinutes({ ...row, duration: '9' }, terms)).toThrow('limite do intervalo');
    expect(() => confirmedMinutes({ ...row, startDate: '2026-10-31' }, terms)).toThrow('único mês');
    const records = [
      { ...row, id: 'one' },
      { ...row, id: 'two', unit: 'DAYS' as const, duration: '2.9', endDate: '2026-11-05' },
      { ...row, id: 'bridge', unit: 'DAYS' as const, duration: '1', startDate: '2026-10-31' },
      { ...row, id: 'future', endDate: '2026-12-01' },
      { ...row, id: 'year', startDate: '2025-12-31' },
    ];
    expect(absenceExcess(records, '2026-11-20', 480)).toMatchObject({
      monthDays: 3, yearDays: 4, level: 'NEAR', pendingIds: ['future', 'year'], unallocatedToMonthIds: ['bridge'],
    });
    expect(absenceExcess(records, '2026-11-20', null)).toMatchObject({
      monthDays: 2, pendingIds: ['one', 'future', 'year'],
    });
  });
  test('runs a deterministic synthetic scenario and reconciles decimal totals', () => {
    const simulator = new SimulateSamplePayrollUseCase();
    const result = simulator.execute(18, scenario);
    expect(result).toEqual(simulator.execute(18, { ...scenario }));
    expect(result.grossAmount).toBe('110000.00');
    expect(result.totalDeductions).toBe('10500.00');
    expect(result.netAmount).toBe('99500.00');
    expect(result.employerCostsAmount).toBe('2200.00');
    expect(result.lines.find(line => line.code === 'SAMPLE_ANNUAL_ALLOWANCE')?.amount).toBe('2500.00');
    expect(result.trace.calculationInputHash).toBe(result.trace.inputHash);
    expect(result.trace.resultHash).not.toBe(simulator.execute(19, scenario).trace.resultHash);
    expect(simulator.execute(18, { ...scenario, deductionAuthorized: false }).issues)
      .toEqual([expect.objectContaining({ code: 'UNAUTHORIZED_DEDUCTION_IGNORED' })]);
  });

  describe('Angolan monthly payroll 2026', () => {
    const period = { startDate: '2026-11-01', endDate: '2026-11-30' };
    const earning = (code: string, amount: string, sourceReference = code) => ({
      kind: 'EARNING' as const, code, amount, sourceReference,
    });
    const rules: PayrollLegalRuleSet = {
      ...ao2026Definition, compatibility: { engineVersions: [AO_2026_ENGINE] },
      ruleSetId: 'ao', version: '2026.1', status: 'PUBLISHED', jurisdiction: 'AO',
      sourceReference: 'fixture', effectiveFrom: '2026-01-01', effectiveTo: '2026-12-31',
    };
    const run = (baseSalary: string, components: PayrollEngineInput['segments'][0]['components'] = [],
      override: Partial<PayrollEngineInput> = {}) => new PayrollCalculationService().calculate({
      tenantId: 1, employeeId: 'worker', payrollRunId: 'run', period, currency: 'AOA',
      engineVersion: AO_2026_ENGINE, legalRules: rules, inputHash: 'fixture', regime: 'GENERAL',
      segments: [{ ...period, baseSalary, components }], ...override,
    });
    test('applies the inclusive boundaries, fixed amounts and truncated contributions', () => {
      expect(run('300000')).toMatchObject({
        grossAmount: '300000.00', contributionBase: '300000.00', employeeSocialSecurity: '9000.00',
        employerSocialSecurity: '24000.00', incomeTax: '47630.00', taxableAmount: '291000.00',
        netAmount: '243370.00', totalEmployerCost: '324000.00',
      });
      expect(run('154639.17').incomeTax).toBe('0.00');
      expect(run('154639.18').incomeTax).toBe('12500.00');
      expect(run('300000', [], { regime: 'RETIRED' }).employeeSocialSecurity).toBe('24000.00');
      expect(() => run('300000', [], { regime: 'SPECIAL' })).toThrow(/especial/);
    });
    test('groups the food and travel exemptions, excludes vacation from INSS and preserves negative tax adjustments', () => {
      const tax = run('100000', [
        earning('MEAL', '20000', 'meal1'), earning('ALIMENTACAO', '20000', 'meal2'),
        earning('TRANSPORT', '30000'), earning('VACATION', '10000'),
      ]);
      expect(tax.monthly).toMatchObject({ gross: '180000.00', inssBase: '170000.00',
        irtSubject: '120000.00', irtBase: '114900.00' });
      const original = run('154639.18');
      const adjusted = run('0', [earning('MEAL', '100')], {
        monthlyOpening: { runIds: ['original'], earnings: [{ code: 'BASE_SALARY', amount: original.grossAmount }],
          inssEmployee: original.employeeSocialSecurity, inssEmployer: original.employerSocialSecurity,
          irt: original.incomeTax, otherDeductions: '0.00', lineCount: 1, lineIds: ['base-salary'] },
      });
      expect(adjusted).toMatchObject({ grossAmount: '100.00', incomeTax: '-12500.00',
        totalDeductions: '-12497.00', netAmount: '12597.00' });
    });
    test('reconciles the documented 150000 Kz complement with the monthly tax bracket', () => {
      const first = run('150000.00');
      expect(first).toMatchObject({ grossAmount: '150000.00', employeeSocialSecurity: '4500.00',
        taxableAmount: '145500.00', incomeTax: '0.00', netAmount: '145500.00' });

      const complement = run('0.00', [{
        ...earning('OTHER_SUBJECT', '150000.00', 'complement'), evidence: 'Complemento apurado e conferido.',
      }], {
        monthlyOpening: {
          runIds: ['first'], earnings: [{ code: 'BASE_SALARY', amount: first.grossAmount }],
          inssEmployee: first.employeeSocialSecurity, inssEmployer: first.employerSocialSecurity,
          irt: first.incomeTax, otherDeductions: first.otherDeductions, lineCount: 1, lineIds: ['first-base'],
        },
      });
      expect(complement).toMatchObject({ grossAmount: '150000.00', employeeSocialSecurity: '4500.00',
        incomeTax: '47630.00', netAmount: '97870.00',
        monthly: { gross: '300000.00', inssBase: '300000.00', irtBase: '291000.00' } });
      expect(Money.parse(first.netAmount).add(Money.parse(complement.netAmount)).toString()).toBe('243370.00');
    });

    test('uses the effective amounts after hourly absence and two attendance allowances', () => {
      const actual = run('228800.00', [earning('MEAL', '22000.00'), earning('TRANSPORT', '11000.00')], {
        attendance: { absencePlan: { signature: 'a'.repeat(64), month: '2026-11', minutes: 480,
          terms: { weeklyMinutes: 2640, dailyMinutes: 480, workingDays: 22, mealPolicy: 'ATTENDANCE', transportPolicy: 'ATTENDANCE' } } },
      });
      expect(actual).toMatchObject({ grossAmount: '250700.00', contributionBase: '250700.00',
        employeeSocialSecurity: '7521.00', taxableAmount: '211679.00',
        monthly: { irtSubject: '219200.00' } });
      expect(actual.trace.steps).toEqual(expect.arrayContaining([
        expect.objectContaining({ code: 'ABSENCE_BASE', amount: '9600.00' }),
        expect.objectContaining({ code: 'ABSENCE_MEAL', amount: '1000.00' }),
        expect.objectContaining({ code: 'ABSENCE_TRANSPORT', amount: '500.00' }),
      ]));
    });

    test('rejects opening a new fiscal year with the 2026 payroll profile', () => {
      const next = { startDate: '2027-01-01', endDate: '2027-01-31' };
      expect(() => run('300000', [], {
        period: next, segments: [{ ...next, baseSalary: '300000', components: [] }],
        legalRules: { ...rules, effectiveTo: '2027-12-31' },
      })).toThrow(expect.objectContaining({ code: 'UNSUPPORTED_PAYROLL_MONTH' }));
    });
    test('rejects excess or duplicate inputs, unqualified overtime and discounts beyond the cap', () => {
      const deduction = { code: 'VOLUNTARY_DEDUCTION', kind: 'DEDUCTION' as const,
        sourceReference: 'deduction', amount: '60842.50' };
      expect(run('300000', [deduction], { simulation: true }).otherDeductions).toBe('60842.50');
      expect(() => run('300000', [{ ...deduction, amount: '60842.51' }])).toThrow(/limite mensal/);
      expect(() => run('300000', [earning('OVERTIME', '10')])).toThrow(/memória/);
      expect(() => run('300000', [earning('TERMINATION', '10')])).toThrow(/cessação/);
      expect(() => run('300000', [earning('IN_KIND', '10')])).toThrow(/desconhecida/);
      expect(() => run('300000', [earning('MEAL', '10'), earning('MEAL', '20')])).toThrow(/identificador/);
      expect(() => run('300000', Array.from({ length: 200 }, (_, id) => earning('MEAL', '1', String(id))))).toThrow(/200/);
      expect(run('300000', [{ ...earning('OVERTIME', '1'), evidence: 'Autorização RH 2026' }]).grossAmount).toBe('300001.00');
    });
    test('rounds total overtime minutes before applying the monthly rates', () => {
      expect(calculateDaytimeOvertime('228800', '44', 14).amount).toBe('0.00');
      expect(calculateDaytimeOvertime('228800', '44', 15).amount).toBe('900.00');
      expect(calculateDaytimeOvertime('228800', '44', 44).amount).toBe('900.00');
      expect(calculateDaytimeOvertime('228800', '44', 45).amount).toBe('1800.00');
      expect(calculateDaytimeOvertime('228800', '44', 1830)).toEqual({
        hourlyReference: '1200.00', payableMinutes: 1830, amount: '55050.00',
      });
      expect(() => calculateDaytimeOvertime('228800', '55', 30)).toThrow(/54/);
    });
    test('uses the aggregate monthly discount cap only for the definitive complement', () => {
      const prior = run('300000');
      const monthlyOpening = { runIds: ['prior'], earnings: [{ code: 'BASE_SALARY', amount: prior.grossAmount }],
        inssEmployee: prior.employeeSocialSecurity, inssEmployer: prior.employerSocialSecurity,
        irt: prior.incomeTax, otherDeductions: '60000.00', lineCount: 1, lineIds: ['base-salary'] };
      const deduction = { code: 'VOLUNTARY_DEDUCTION', kind: 'DEDUCTION' as const,
        sourceReference: 'deduction', amount: '3281.00' };
      const meal = earning('MEAL', '10000');
      expect(run('0', [meal, deduction], { monthlyOpening }).otherDeductions).toBe('3281.00');
      expect(() => run('0', [meal, { ...deduction, amount: '3281.01' }], { monthlyOpening })).toThrow(/limite mensal/);
      expect(() => run('0', [meal, deduction], { monthlyOpening, simulation: true })).toThrow(/limite mensal/);
    });
  });

  test('preserves cent precision and applies explicit rounding at ties', () => {
    expect(Money.parse('9007199254740999.98').add(Money.parse('0.01')).toString()).toBe('9007199254740999.99');
    expect(Money.parse('2.345').round('HALF_EVEN').toString()).toBe('2.34');
    expect(Money.parse('-2.345').round('HALF_UP').toString()).toBe('-2.35');
    expect(Money.parse('0.001').round('UP').toString()).toBe('0.01');
    expect(Money.parse('0.009').round('DOWN').toString()).toBe('0.00');
    expect(Money.parse('100').multiplyRate(Percentage.parse('0.05', 'sample rate')).toString()).toBe('5.00');
    expect(Money.parse('100').multiplyRate(DecimalRate.parse('1.25')).toString()).toBe('125.00');
    expect(() => Percentage.parse('1.000001', 'sample rate')).toThrow('Invalid sample rate.');
  });

  test('detects changed inputs and records versions and rounding in the result hash', () => {
    const engine = new PayrollCalculationService();
    const first = new SimulateSamplePayrollUseCase(engine).execute(18, scenario);
    const change = new SimulateSamplePayrollUseCase(engine).execute(18, { ...scenario, rounding: 'HALF_UP' });
    expect(first.netAmount).toEqual(change.netAmount);
    expect(first.trace.resultHash).not.toEqual(change.trace.resultHash);
    const rules: PayrollLegalRuleSet = {
      ruleSetId: 'fixture', version: 'fixture-1', status: 'PUBLISHED', jurisdiction: 'AO',
      sourceReference: 'fixture', effectiveFrom: '2026-01-01',
      roundingPolicy: { mode: 'HALF_EVEN', scale: 2 }, laborRules: { prorationBasis: 'CALENDAR_DAYS' },
      socialSecurityRules: { employeeRate: '0', employerRate: '0', minimumBase: '50000' },
      incomeTaxRules: { calculation: 'PROGRESSIVE', brackets: [{ from: '0', rate: '0' }] },
      deductionRules: { protectedNetAmount: '50000' },
    };
    const period = { startDate: '2026-11-01', endDate: '2026-11-30' };
    const body: Omit<PayrollEngineInput, 'inputHash'> = {
      tenantId: 18, employeeId: 'fixture', payrollRunId: 'fixture', currency: 'AOA', engineVersion: '1.0.0', period,
      segments: [{ ...period, baseSalary: '100000', components: [] }], legalRules: rules,
    };
    const inputHash = sha256(body);
    const input = { ...body, inputHash, calculationInputHash: inputHash };
    expect(engine.calculate(input).netAmount).toBe('100000.00');
    const withLoan = (amount: string) => {
      const calculation = {
        ...body,
        deductions: [{ code: 'LOAN_INSTALLMENT', requestedAmount: amount, priority: 100,
          sourceReference: 'loan-installment:fixture', authorized: true, category: 'LOAN', exact: true }],
      };
      return engine.calculate({ ...calculation, inputHash: sha256(calculation) });
    };
    expect(withLoan('50000.00').netAmount).toBe('50000.00');
    expect(() => withLoan('50000.01')).toThrow(/excedem o limite mensal/);
    expect(() => engine.calculate({ ...input, segments: [{ ...period, baseSalary: '99999', components: [] }] }))
      .toThrow('Calculation input integrity check failed.');
    const historical = engine.calculate(input);
    const diff = engine.calculateDifference({ ...body, inputHash, originalResult: historical });
    expect(diff.netAmount).toBe('0.00');
    expect(diff.trace.resultHash).not.toBe(historical.trace.resultHash);
    const { trace, ...baseResult } = historical;
    const legacy = { ...baseResult, trace: { ...trace, hashVersion: undefined, resultHash: sha256(baseResult) } };
    expect(engine.calculateDifference({ ...body, inputHash, originalResult: legacy }).netAmount).toBe('0.00');
    expect(() => engine.calculateDifference({
      ...body, inputHash, originalResult: { ...historical, trace: { ...historical.trace, engineVersion: 'unknown' } },
    })).toThrow('Historical payroll result integrity check failed.');
  });
});
