import {
  calculateGrossCessation, cessationService, grossCessationInput, GrossCessationInput,
} from '../../modules/cessation/domain/gross-cessation';

const input: GrossCessationInput = {
  reason: 'OBJECTIVE_CAUSE', effectiveMonths: 3,
  documentationBasis: 'Acta e mapa de acerto conferidos.', documents: ['Acta 12'],
  confirmations: { procedure: true, seniority: true, effectiveService: true, vacation: true,
    paymentsReconciled: true, notice: true, documents: true },
  vacation: { vestedDays: '0', proportionalDays: '0', dailyValue: '0' },
  vacationGratuity: { percentage: '50', paid: '0' }, christmasGratuity: { percentage: '50', paid: '0' },
  unpaidGrossWages: '0', otherCredits: '0', noticeToWorker: '0', employerCredit: '0',
};
const calculate = (override: Partial<GrossCessationInput> = {}, base = '300000.00') =>
  calculateGrossCessation('2021-01-01', '2026-03-31', base, { ...input, ...override });

describe('preparação bruta de cessação', () => {
  it('inclui o último dia, ajusta aniversários e arredonda antiguidade a partir dos três meses', () => {
    expect(cessationService('2021-01-01', '2026-03-31')).toMatchObject({
      completeYears: 5, remainingMonths: 3, indemnityYears: 6, maxEffectiveMonths: 3,
    });
    expect(cessationService('2021-01-01', '2026-02-28')).toMatchObject({ remainingMonths: 2, indemnityYears: 5 });
    expect(cessationService('2024-01-31', '2024-02-28').fullMonths).toBe(1);
    expect(cessationService('2024-01-31', '2024-02-27').fullMonths).toBe(0);
    expect(cessationService('2021-01-01', '2025-12-31').maxEffectiveMonths).toBe(12);
    expect(() => cessationService('2024-01-31', '2026-02-29')).toThrow(/datas válidas/);
    expect(() => cessationService('2024-01-31', '2024-01-30')).toThrow(/datas válidas/);
  });

  it('calcula as parcelas por motivo, incluindo alternativas e mínimo do artigo 310.º', () => {
    expect(calculate().compensation).toBe('1650000.00');
    expect(calculate({ reason: 'INSOLVENCY_OR_EXTINCTION' }).compensation).toBe('900000.00');
    expect(calculate({ reason: 'SPECIFIC_NON_REINSTATEMENT' }).compensation).toBe('900000.00');
    expect(calculateGrossCessation('2026-01-01', '2026-03-31', '300000', {
      ...input, reason: 'UNLAWFUL_OR_RECOGNIZED_INDIRECT_DISMISSAL',
    }).compensation).toBe('900000.00');
    expect(calculate({ reason: 'WRITTEN_AGREEMENT', agreementAmount: '234.56' }).compensation).toBe('234.56');
    expect(calculate({ reason: 'CONFIRMED_END_OF_TERM' }).compensation).toBe('0.00');
    expect(calculate({ reason: 'CONFIRMED_DISCIPLINARY_DISMISSAL' }).compensation).toBe('0.00');
    expect(calculate({ reason: 'WORKER_RESIGNATION' }).compensation).toBe('0.00');
    expect(() => calculate({ reason: 'WRITTEN_AGREEMENT' })).toThrow(/valor do acordo/);
    expect(() => calculate({ agreementAmount: '50' })).toThrow(/mútuo acordo/);
  });

  it('soma só créditos ao trabalhador e separa pagamentos acima do proporcional', () => {
    expect(calculate({
      reason: 'WORKER_RESIGNATION',
      vacation: { vestedDays: '1.25', proportionalDays: '0.25', dailyValue: '100.01', dailyValueBasis: 'Folha confirmada.' },
      vacationGratuity: { percentage: '50', paid: '40000' },
      christmasGratuity: { percentage: '50.00', paid: '35000' },
      unpaidGrossWages: '500', otherCredits: '25.10', noticeToWorker: '200', employerCredit: '750',
    })).toMatchObject({
      unusedVacation: '150.02', suggestedProportionalVacationDays: 6, grossTotal: '3375.12', employerCredit: '750.00',
      vacationGratuity: { proportional: '37500.00', due: '0.00', overpaid: '2500.00' },
      christmasGratuity: { due: '2500.00', overpaid: '0.00' },
    });
  });

  it('valida confirmação, precisão, dias e meses à data da saída', () => {
    expect(() => calculate({ effectiveMonths: 4 })).toThrow(/excedem/);
    expect(() => calculate({ vacation: { vestedDays: '1', proportionalDays: '0', dailyValue: '100' } })).toThrow(/fundamento/);
    expect(grossCessationInput.safeParse({ ...input, effectiveMonths: 1.5 }).success).toBe(false);
    expect(grossCessationInput.safeParse({ ...input, christmasGratuity: { percentage: '49.99', paid: '0' } }).success).toBe(false);
    expect(grossCessationInput.safeParse({ ...input, christmasGratuity: { percentage: '50.001', paid: '0' } }).success).toBe(false);
    expect(grossCessationInput.safeParse({ ...input, confirmations: { ...input.confirmations, paymentsReconciled: false } }).success).toBe(false);
  });
});
