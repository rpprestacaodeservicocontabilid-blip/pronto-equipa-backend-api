import { baiDebitNib, consolidateBaiBalances, prepareBaiBeneficiaries, validateBaiTerms } from '../../modules/payroll/domain/bai-export';

const nib = '004000000000000000001';
const iban = `AO06${nib}`;

test('agrupa por trabalhador e exporta apenas o saldo depois de pagamentos parciais', () => {
  const rows = consolidateBaiBalances([
    { employeeId: 'ana', net: '200000.00', paid: '50000.00', balance: '150000.00' },
    { employeeId: 'ana', net: '25000.00', paid: '25000.00', balance: '0.00' },
    { employeeId: 'bia', net: '60000.00', paid: '60000.00', balance: '0.00' },
    { employeeId: 'rui', net: '32000.50', paid: '0.00', balance: '32000.50' },
  ]);
  expect(rows).toEqual([
    { employeeId: 'ana', net: '225000.00', paid: '75000.00', balance: '150000.00' },
    { employeeId: 'rui', net: '32000.50', paid: '0.00', balance: '32000.50' },
  ]);
  const banks = new Map([
    ['ana', { name: 'Ana', accountName: ' Ana José ', iban: iban.toLowerCase(), email: 'ana@fixture.test' }],
    ['rui', { name: 'Rui João', accountName: ' ', iban: 'AO06 0041 00000000000000002' }],
  ]);
  expect(prepareBaiBeneficiaries(rows, banks, 'Salários de Outubro')).toEqual([
    { name: 'Ana José', iban, amount: '150000.00', reference: 'Salários de Outubro', email: 'ana@fixture.test' },
    { name: 'Rui João', iban: 'AO06004100000000000000002', amount: '32000.50', reference: 'Salários de Outubro', email: '' },
  ]);
});

test('rejeita entradas negativas e saldos que não correspondem a líquido menos pago', () => {
  const entry = { employeeId: 'ana', net: '200000.00', paid: '50000.00', balance: '150000.00' };
  expect(() => consolidateBaiBalances([{ ...entry, paid: '200001.00', balance: '-1.00' }, entry])).toThrow(/acima do líquido/);
  expect(() => consolidateBaiBalances([{ ...entry, balance: '150001.00' }])).toThrow(/não reconcilia/);
  expect(() => consolidateBaiBalances([{ ...entry, pendingBank: true }])).toThrow(/por confirmar/);
  expect(() => prepareBaiBeneficiaries(consolidateBaiBalances([entry]), new Map([
    ['ana', { name: 'Ana', iban: 'AO07004000000000000000001' }],
  ]), 'Outubro')).toThrow(/AO06/);
});

test('normaliza a conta BAI debitada e valida a data e a referência', () => {
  expect(baiDebitNib({ iban: 'AO06 0040 00000000000000001' })).toBe(nib);
  expect(baiDebitNib({ accountNumber: nib })).toBe(nib);
  expect(() => baiDebitNib({ accountNumber: '004100000000000000001' })).toThrow(/0040/);
  expect(() => baiDebitNib({ iban, accountNumber: '004000000000000000002' })).toThrow(/duas contas/);
  expect(validateBaiTerms('2024-02-29', ' Outubro ')).toEqual({ paymentDate: '2024-02-29', reference: 'Outubro' });
  expect(() => validateBaiTerms('2026-02-29', 'Outubro')).toThrow(/data/);
  expect(() => validateBaiTerms('2026-10-01', 'a ')).toThrow(/referência/);
});
