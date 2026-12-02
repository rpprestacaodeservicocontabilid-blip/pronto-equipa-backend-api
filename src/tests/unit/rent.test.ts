import { hash } from '../../modules/payroll/domain/payroll-result';
import {
  rentConfiguration, rentDelivery, rentNameKey, rentPendencies, rentPeriod, rentReference, rentWorkerIncluded,
  requireRentPackage, validateRentDelivery, type RentSnapshot,
} from '../../modules/rent/domain/rent';

const period = rentPeriod(2026);
const today = '2026-04-01';
const snapshot: RentSnapshot = {
  year: 2026, period, regime: 'REGULAR_ANNUAL', attachments: [],
  company: { name: 'Empresa de teste', nif: '123456789', niss: '00000001', email: 'rent@example.test', phone: '900000000',
    address: 'Morada de teste', municipalityCode: 'M1', provinceCode: 'P1', employmentCenterCode: 'CE1', demo: true },
  centers: [{ id: 'c1', name: 'Centro São Pedro', provinceCode: 'P1', municipalityCode: 'M1',
    activityCode: 'A1', address: 'Morada do centro', phone: '900000000', email: 'centro@example.test',
    instrument: 'Instrumento confirmado', workerCount: 1 }],
  workers: [{ id: 'w1', name: 'João da Conceição', employeeNumber: '0001', archived: true,
    nif: '123456789', niss: '00000010', birthDate: '1990-01-01', admissionDate: '2020-01-01',
    terminationDate: '2025-04-01', referenceDate: '2025-04-01', centerId: 'c1', address: 'Morada do trabalhador',
    angolanNationality: true, nationalityCode: 'N1', provinceCode: 'P1', municipalityCode: 'M1',
    genderCode: 'G1', maritalStatusCode: 'E1', educationCode: 'A1', categoryCode: 'C1', employmentStatusCode: 'S1', functionCode: 'F1',
    document: { kind: 'BI', code: 'D1', number: '00001LA01', issuedOn: '2021-01-01', expiresOn: '2030-01-01' },
    historicalSalary: '300000.00', contractSalary: '300000.00', totalRemuneration: '315000.00', totalConfirmed: true,
    attachments: [{ documentId: 'doc1', kind: 'IDENTITY', versionId: 'v1', name: 'BI.pdf' }] }],
};

describe('RENT anual', () => {
  test('conta os dois limites civis, distingue saída anterior e mantém admissão em falta', () => {
    expect(period).toEqual({ start: '2025-04-01', end: '2026-03-31' });
    expect(rentWorkerIncluded(period, '2026-03-31')).toBe(true);
    expect(rentWorkerIncluded(period, '2026-04-01')).toBe(false);
    expect(rentWorkerIncluded(period, '2020-01-01', '2025-04-01')).toBe(true);
    expect(rentWorkerIncluded(period, '2020-01-01', '2025-03-31')).toBe(false);
    expect(rentWorkerIncluded(period)).toBe(true);
    expect(rentReference(period, '2025-04-01')).toBe('2025-04-01');
    expect(rentReference(period, '2026-04-01')).toBe('2026-03-31');
  });

  test('identifica faltas de dados sem presumir códigos, visto ou remuneração', () => {
    const workers = snapshot.workers.map(worker => ({ ...worker, admissionDate: undefined, centerId: 'fora',
      nationalityCode: undefined, totalRemuneration: undefined, totalConfirmed: undefined,
      document: { ...worker.document, kind: 'PASSPORT' as const, issuedOn: '2031-01-02' },
    }));
    expect(rentPendencies({ ...snapshot, workers }, today).map(issue => issue.field)).toEqual(expect.arrayContaining([
      'admissionDate', 'nationalityCode', 'centerId', 'totalRemuneration',
      'document.issuedOn', 'document.expiresOn', 'document.visaNumber', 'attachments.visa',
    ]));
    expect(rentNameKey(' Centro  SÃO Pedro ')).toBe('centro sao pedro');
    expect(rentPendencies({ ...snapshot, centers: [...snapshot.centers,
      { ...snapshot.centers[0], id: 'c2', name: 'Centro Sao Pedro' }] }, today))
      .toContainEqual(expect.objectContaining({ scope: 'CENTER', id: 'c2', field: 'name' }));
  });

  test('reserva o pacote ao período concluído, aos dados revistos e à ausência de pendências', () => {
    expect(rentPendencies(snapshot, today)).toEqual([]);
    expect(() => requireRentPackage(snapshot, [], hash(snapshot), today)).not.toThrow();
    expect(() => requireRentPackage(snapshot, [], hash(snapshot), period.end)).toThrow(/concluído/);
    expect(() => requireRentPackage(snapshot, [], 'anterior', today)).toThrow(/Reveja/);
    expect(() => requireRentPackage(snapshot, [{ scope: 'COMPANY', field: 'nif', message: 'Em falta' }], hash(snapshot), today))
      .toThrow(/pendências/);
    expect(rentConfiguration.safeParse({ regime: 'SEASONAL', company: {}, centers: [], attachments: [] }).success).toBe(false);
  });

  test('exige data e referência juntas e aceita a data de fim na declaração', () => {
    expect(rentDelivery.safeParse({ date: today }).success).toBe(false);
    expect(rentDelivery.safeParse({ date: '2026-02-30', reference: 'ABCDE' }).success).toBe(false);
    expect(() => validateRentDelivery(period, period.end, today)).not.toThrow();
    expect(() => validateRentDelivery(period, '2026-03-30', today)).toThrow(/fim do período/);
    expect(() => validateRentDelivery(period, '2026-04-02', today)).toThrow(/hoje/);
  });
});
