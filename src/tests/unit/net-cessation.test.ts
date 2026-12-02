import { calculateNetCessation, netCessationInput, type NetCessationInput } from '../../modules/cessation/domain/net-cessation';
import { calculateGrossCessation } from '../../modules/cessation/domain/gross-cessation';

const input: NetCessationInput = {
  month: '2026-03', taxTreatment: 'NORMAL_GROUP_A', regime: 'GENERAL',
  confirmations: { period: true, nature: true, completePriorHistory: true, noDuplicateCredits: true },
  excludedCases: { personalExemption: false, specialTaxDecision: false, garnishment: false,
    previouslyDeclaredWages: false, splitCompetences: false },
  otherCredits: { type: 'DOCUMENTED_TRAVEL_REIMBURSEMENT', evidence: 'Comprovativos da deslocação 12.' },
  unpaidWagesEvidence: 'Salários não declarados reconciliados pelo mapa 14.',
  otherDeductions: { amount: '1000', authorization: 'Autorização escrita 4/2026.' },
};
const gross = calculateGrossCessation('2020-01-01', '2026-03-31', '200000', {
  reason: 'WRITTEN_AGREEMENT', agreementAmount: '50000', effectiveMonths: 3, documentationBasis: 'Acta de cessação assinada.',
  documents: ['AC/26'], confirmations: { procedure: true, seniority: true, effectiveService: true,
    vacation: true, paymentsReconciled: true, notice: true, documents: true },
  vacation: { vestedDays: '1', proportionalDays: '0', dailyValue: '10000', dailyValueBasis: 'Folha de acerto confirmada.' },
  vacationGratuity: { percentage: '50', paid: '15000' }, christmasGratuity: { percentage: '50', paid: '15000' },
  unpaidGrossWages: '20000', noticeToWorker: '10000', otherCredits: '10000', employerCredit: '4000',
});
const prior: NonNullable<Parameters<typeof calculateNetCessation>[2]> = {
  regime: 'GENERAL', gross: 20_000_000n, inssBase: '200000.00', irtSubject: '200000.00',
  irtBase: '194000.00', employeeInss: 600_000n, employerInss: 1_600_000n, irt: 1_954_000n,
};

describe('liquidação fiscal da cessação', () => {
  it('calcula apenas as diferenças de INSS e IRT quando já há remunerações no mês', () => {
    const result = calculateNetCessation(gross, input, prior);
    expect(result).toMatchObject({
      gross: '120000.00',
      previous: { gross: '200000.00', inssBase: '200000.00', irtSubject: '200000.00', irt: '19540.00' },
      current: { inssBase: '100000.00', irtSubject: '110000.00', inssEmployee: '3000.00', inssEmployer: '8000.00', irt: '29900.00' },
      monthly: { inssBase: '300000.00', irtBase: '301000.00', irt: '49440.00' },
      afterTax: '87100.00', deductionLimit: '21775.00', otherDeductions: '1000.00', net: '86100.00', employerCredit: '4000.00',
    });
    expect(calculateNetCessation(gross, input).current.irt).toBe('0.00');
  });

  it('reconcilia a cessação objectiva com o salário fechado no mesmo mês', () => {
    const settlement = calculateGrossCessation('2021-01-01', '2026-12-31', '300000.00', {
      reason: 'OBJECTIVE_CAUSE', effectiveMonths: 12,
      documentationBasis: 'Acta e mapa de acerto conferidos.', documents: ['Acta 12'],
      confirmations: { procedure: true, seniority: true, effectiveService: true,
        vacation: true, paymentsReconciled: true, notice: true, documents: true },
      vacation: { vestedDays: '0', proportionalDays: '0', dailyValue: '0' },
      vacationGratuity: { percentage: '50', paid: '0' }, christmasGratuity: { percentage: '50', paid: '0' },
      unpaidGrossWages: '0', otherCredits: '0', noticeToWorker: '0', employerCredit: '0',
    });
    expect(settlement).toMatchObject({ compensation: '1650000.00', grossTotal: '1950000.00',
      vacationGratuity: { due: '150000.00' }, christmasGratuity: { due: '150000.00' } });

    const result = calculateNetCessation(settlement, { ...input, month: '2026-12',
      otherCredits: { type: 'NONE' }, otherDeductions: { amount: '0.00' },
    }, {
      regime: 'GENERAL', gross: 30_000_000n, inssBase: '300000.00', irtSubject: '300000.00',
      irtBase: '291000.00', employeeInss: 900_000n, employerInss: 2_400_000n, irt: 4_763_000n,
    });
    expect(result).toMatchObject({
      current: { inssBase: '1800000.00', irtSubject: '1950000.00',
        inssEmployee: '54000.00', inssEmployer: '144000.00', irt: '397630.00' },
      monthly: { inssBase: '2100000.00', irtSubject: '2250000.00',
        inssEmployee: '63000.00', irtBase: '2187000.00', irt: '445260.00' },
      net: '1498370.00',
    });
  });
  it('aplica as taxas de reformado e distingue gratificação de férias e outros créditos', () => {
    const result = calculateNetCessation(gross, { ...input, regime: 'RETIRED', otherCredits: { type: 'REMUNERATION' } });
    expect(result.current).toMatchObject({
      inssBase: '110000.00', irtSubject: '120000.00', inssEmployee: '8800.00', inssEmployer: '8800.00',
    });
    expect(result.items.find(item => item.code === 'VACATION_GRATUITY')).toMatchObject({ inss: false, irt: true });
    expect(() => calculateNetCessation(gross, { ...input, regime: 'RETIRED' }, prior)).toThrow(/regime/);
    expect(() => calculateNetCessation(gross, input, { ...prior, irt: prior.irt + 1n })).toThrow(/retenções/);
  });

  it('trunca o limite ao cêntimo e exige autorização para descontos positivos', () => {
    const tiny = { ...gross, grossTotal: '1.03', compensation: '0.00', unusedVacation: '0.00',
      vacationGratuity: { ...gross.vacationGratuity, due: '0.00' },
      christmasGratuity: { ...gross.christmasGratuity, due: '0.00' },
      unpaidGrossWages: '0.00', noticeToWorker: '0.00', otherCredits: '1.03' };
    const authorized = { ...input, otherDeductions: { ...input.otherDeductions, amount: '0.25' } };
    expect(calculateNetCessation(tiny, authorized)).toMatchObject({ afterTax: '1.03', deductionLimit: '0.25', net: '0.78' });
    expect(() => calculateNetCessation(tiny, { ...input, otherDeductions: { amount: '0.25' } })).toThrow(/autorização/);
    expect(() => calculateNetCessation(tiny, { ...authorized, otherDeductions: { ...authorized.otherDeductions, amount: '0.26' } }))
      .toThrow(/25%/);
  });

  it('bloqueia parcelas sem prova e casos que exigem regime próprio', () => {
    expect(gross.grossTotal).toBe('120000.00');
    expect(() => calculateNetCessation(gross, { ...input, unpaidWagesEvidence: undefined })).toThrow(/declarados/);
    expect(() => calculateNetCessation(gross, { ...input, otherCredits: { type: 'NONE' } })).toThrow(/Classifique/);
    expect(() => calculateNetCessation({ ...gross, grossTotal: '120000.01' }, input)).toThrow(/conciliam/);
    expect(netCessationInput.safeParse({ ...input, month: '2027-01' }).success).toBe(false);
    expect(netCessationInput.safeParse({ ...input, excludedCases: { ...input.excludedCases, garnishment: true } }).success).toBe(false);
    expect(netCessationInput.safeParse({ ...input, otherCredits: { type: 'DOCUMENTED_TRAVEL_REIMBURSEMENT', evidence: 'x' } }).success)
      .toBe(false);
  });

  it('bloqueia um líquido negativo após o salto de escalão do mês', () => {
    const tiny = { ...gross, grossTotal: '0.01', compensation: '0.00', unusedVacation: '0.00',
      vacationGratuity: { ...gross.vacationGratuity, due: '0.01' },
      christmasGratuity: { ...gross.christmasGratuity, due: '0.00' },
      unpaidGrossWages: '0.00', noticeToWorker: '0.00', otherCredits: '0.00' };
    const opening = { ...prior, gross: 15_000_000n, inssBase: '0.00', irtSubject: '150000.00', irtBase: '150000.00',
      employeeInss: 0n, employerInss: 0n, irt: 0n };
    expect(() => calculateNetCessation(tiny, {
      ...input, otherCredits: { type: 'NONE' }, otherDeductions: { amount: '0.00' },
    }, opening)).toThrow(/líquido após INSS e IRT é negativo/);
  });
});
