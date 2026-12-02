import { strFromU8, unzipSync } from 'fflate';
import { assertEmploymentEligibility, declarationNet, validateDeclarationTerms, type EmploymentDeclaration } from
  '../../modules/payroll/domain/employment-declaration';
import { renderEmploymentDeclaration } from '../../modules/payroll/infrastructure/employment-declaration-renderer';

const terms = {
  employeeId: 'employee', referenceMonth: '2026-11', issueDate: '2026-12-01',
  location: 'Luanda', purpose: 'abertura de conta', signatoryName: 'Lúcia Gonçalves', signatoryRole: 'Directora de RH',
};

test('valida o mês, a data civil e os campos necessários à emissão', () => {
  expect(validateDeclarationTerms(terms)).toEqual(terms);
  expect(() => validateDeclarationTerms({ ...terms, issueDate: '2026-02-29' })).toThrow(/data de emissão/);
  expect(() => validateDeclarationTerms({ ...terms, referenceMonth: '2027-01' })).toThrow(/mês de referência/);
  expect(() => validateDeclarationTerms({ ...terms, purpose: 'a'.repeat(501) })).toThrow(/purpose/);
  expect(() => validateDeclarationTerms({ ...terms, signatoryRole: ' ' })).toThrow(/signatoryRole/);
});

test('exige vínculo activo e exclui uma saída na própria data de emissão', () => {
  const employee = { status: 'ACTIVE', archivedAt: null, admissionDate: '2024-02-29', terminationDate: null };
  expect(() => assertEmploymentEligibility(employee, terms.issueDate)).not.toThrow();
  expect(() => assertEmploymentEligibility({ ...employee, terminationDate: terms.issueDate }, terms.issueDate)).toThrow(/vínculo/);
  expect(() => assertEmploymentEligibility({ ...employee, archivedAt: terms.issueDate }, terms.issueDate)).toThrow(/activo/);
  expect(() => assertEmploymentEligibility({ ...employee, admissionDate: '2026-12-02' }, terms.issueDate)).toThrow(/admissão/);
});

test('soma o líquido original de cada fecho único e bloqueia ausência ou saldo negativo', () => {
  const first = { id: 'salary', net: '200000.00' };
  expect(declarationNet([first, { id: 'supplement', net: '25500.23' }, first])).toBe('225500.23');
  expect(declarationNet([{ id: 'zero', net: '0.00' }])).toBe('0.00');
  expect(() => declarationNet([])).toThrow(/não tem fechos/);
  expect(() => declarationNet([{ id: 'negative', net: '-1.00' }])).toThrow(/negativa/);
  expect(() => declarationNet([first, { ...first, net: '190000.00' }])).toThrow(/valores diferentes/);
});

test('gera um DOCX com valores escapados e um PDF com fonte incorporada', async () => {
  const data: EmploymentDeclaration = { ...terms, employerName: 'Mário & Filhos', employerNif: '1234567890',
    employeeName: 'João da Conceição', employeeNif: '1234567891', admissionDate: '2024-02-29',
    job: 'Técnico de operações', net: '225500.23' };
  const files = unzipSync(await renderEmploymentDeclaration(data, 'DOCX'));
  expect(strFromU8(files['word/document.xml'])).toContain('Mário &amp; Filhos');
  expect(strFromU8(files['word/document.xml'])).toContain('225.500,23 Kz');
  expect(strFromU8(files['word/document.xml'])).toContain('29/02/2024');
  expect(strFromU8(files['word/styles.xml'])).toContain('w:styleId="Title"');
  const pdf = await renderEmploymentDeclaration(data, 'PDF');
  expect(pdf.toString('latin1')).toMatch(/^%PDF-/);
  expect(pdf.toString('latin1')).toContain('/FontFile2');
});
