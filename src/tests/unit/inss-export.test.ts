import { buildInssTxt, findInssMunicipalityCode, type InssWorker } from '../../modules/payroll/domain/inss-export';

const worker: InssWorker = { name: '  João  António da Conceição ', registration: '0000112345', admissionDate: '2024-02-29',
  effectiveBase: 12_345_678n, additionalRemuneration: 100_001n };

test('escreve o perfil INSS com posições fixas, ASCII e CRLF', () => {
  const { buffer, filename } = buildInssTxt('2026-10', '004657912', [worker]);
  expect(filename).toBe('46579122026100.txt');
  expect(buffer.length).toBe(544);
  const [header, detail, footer] = buffer.toString('ascii').split('\r\n');
  expect(header).toBe('0027102026N004657912' + ' '.repeat(160));
  expect(detail).toHaveLength(180);
  expect(detail.slice(0, 11)).toBe('10000112345');
  expect(detail.slice(11, 31)).toBe(' '.repeat(20));
  expect(detail.slice(31, 106)).toBe('JOAO ANTONIO DA CONCEICAO'.padEnd(75, ' '));
  expect(detail.slice(106, 120)).toBe('00000012345678');
  expect(detail.slice(120, 134)).toBe('00000000100001');
  expect(detail.slice(134, 142)).toBe('29022024');
  expect(detail.slice(142)).toBe(' '.repeat(38));
  expect(footer).toBe('99' + '0'.repeat(48) + ' '.repeat(130));
});

test.each([
  { admissionDate: '2025-02-29' }, { admissionDate: '1899-12-31' }, { admissionDate: '2026-11-01' },
  { name: 'A'.repeat(61) }, { name: 'é😊' }, { name: ' ' },
  { registration: '00000000000' }, { registration: '00000112345' },
  { effectiveBase: -1n }, { additionalRemuneration: 100_000_000_000_000n },
])('bloqueia dados sem representação válida no TXT (%o)', invalid => {
  expect(() => buildInssTxt('2026-10', '004657912', [{ ...worker, ...invalid }])).toThrow();
});

test('detecta segurados repetidos após preenchimento com zeros', () => {
  expect(() => buildInssTxt('2026-10', '004657912', [worker, { ...worker, registration: '112345' }])).toThrow(/repetida/);
  expect(() => buildInssTxt('2026-10', '000000000', [worker])).toThrow(/inscrição INSS da empresa/);
});

test('procura o município por província e identifica códigos ambíguos', () => {
  const first = { province: 'Luanda', municipality: 'Quiçama', code: '0030' };
  const rows = [first, { ...first, municipality: 'Kissama' }, { ...first, province: 'Bengo', code: '0100' }];
  expect(findInssMunicipalityCode('LUANDA', 'Quis-sama', rows)).toBe('0030');
  expect(findInssMunicipalityCode('Luanda', 'Kissama', [...rows, { ...first, code: '0099' }])).toBe('0000');
  expect(findInssMunicipalityCode('Luanda', 'Luanda', rows)).toBe('0000');
});
