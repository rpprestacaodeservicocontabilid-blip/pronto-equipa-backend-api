import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import type { PayrollEngineInput, PayrollLegalRuleSet } from '../../modules/payroll-engine/domain/contracts/payroll-engine.contract';
import { AO_2026_ENGINE, ao2026Definition } from '../../modules/payroll-engine/domain/rules/ao-2026';
import { PayrollCalculationService } from '../../modules/payroll-engine/domain/services/payroll-calculation.service';
import { consolidateIrt, irtFields } from '../../modules/payroll/domain/irt-export';
import type { MonthlyPayrollEntry } from '../../modules/payroll/domain/monthly-payroll-export';
import { consolidateInss } from '../../modules/payroll/domain/inss-export';
import { validateCalculation } from '../../modules/payroll/domain/payroll-result';
import { renderIrtWorkbook } from '../../modules/payroll/infrastructure/irt-workbook';

const companyNif = '1234567890';
const month = '2026-11';
const employeeId = 'b2c46b9a-d70a-454e-9d01-968b9c5ba73f';
const period = { startDate: '2026-11-01', endDate: '2026-11-30' };
const rules: PayrollLegalRuleSet = { ...ao2026Definition, compatibility: { engineVersions: [AO_2026_ENGINE] },
  ruleSetId: 'ao', version: '2026.1', status: 'PUBLISHED', jurisdiction: 'AO',
  sourceReference: 'fixture', effectiveFrom: '2026-01-01', effectiveTo: '2026-12-31' };
const earning = (code: string, amount: string) => ({ kind: 'EARNING' as const, code, amount, sourceReference: code });

function inputs(baseSalary = '100000.00', regime: 'GENERAL' | 'RETIRED' = 'GENERAL', vacation = false) {
  const input: PayrollEngineInput = {
    tenantId: 1, employeeId, payrollRunId: 'first', period, currency: 'AOA',
    engineVersion: AO_2026_ENGINE, legalRules: rules, inputHash: 'fixture', regime,
    segments: [{ ...period, baseSalary, components: [earning('MEAL', '40000'), earning('TRANSPORT', '40000')] }],
  };
  const engine = new PayrollCalculationService();
  const first = engine.calculate(input);
  const second = engine.calculate({ ...input, payrollRunId: 'second',
    segments: [{ ...period, baseSalary: '0',
      components: [earning('BONUS', '10000'), ...(vacation ? [earning('VACATION', '20000')] : [])] }],
    monthlyOpening: { runIds: ['first'], earnings: first.lines.filter(line => line.type === 'EARNING'),
      inssEmployee: first.employeeSocialSecurity, inssEmployer: first.employerSocialSecurity,
      irt: first.incomeTax, otherDeductions: first.otherDeductions, lineCount: first.monthly!.lineCount, lineIds: first.monthly!.lineIds },
  });
  return [first, second].map((row): MonthlyPayrollEntry => ({
    runId: row.payrollRunId, employeeId, name: '=Ana & José', originalBase: baseSalary, payrollRegime: regime,
    fiscal: { companyNif, nif: '001234567AB', inss: '001', province: 'Luanda', municipality: 'Ingombotas' },
    calculation: validateCalculation({ ...row, deductionsAmount: row.totalDeductions, engineVersion: AO_2026_ENGINE,
      legalRuleSetVersion: rules.version, calculationTraceId: row.trace.calculationTraceId, calculationTrace: row.trace }),
  }));
}

test('partilha a conciliação mensal do INSS e exclui rubricas fora da base contributiva', () => {
  const entries = inputs('100000.00', 'GENERAL', true).map(entry =>
    ({ ...entry, admissionDate: '2020-01-10', fiscal: { ...entry.fiscal, province: '', municipality: '' } }));
  expect(consolidateInss(entries)).toMatchObject([{
    effectiveBase: 10_000_000n, additionalRemuneration: 9_000_000n, admissionDate: '2020-01-10',
  }]);
  expect(() => consolidateInss(inputs('100000.00', 'RETIRED'))).toThrow(/regime geral/);
  expect(() => consolidateInss(entries.slice(1))).toThrow(/sequência/);
});

test('consolida complementos pela base acumulada final e inclui IRT zero', () => {
  expect(consolidateIrt(companyNif, inputs(), 'SIMPLIFIED')).toMatchObject([{
    effectiveBase: '100000.00', exemptBenefits: '60000.00', otherTaxable: '30000.00', gross: '190000.00',
    inssBase: '190000.00', inssEmployee: '5700.00', irtBase: '124300.00', irt: '0.00', inss: '001',
  }]);
  expect(consolidateIrt(companyNif, inputs(), 'DETAILED')).toMatchObject([{
    originalBase: '100000.00', baseCut: '0.00', MEAL: '40000.00', TRANSPORT: '40000.00',
    mealExcess: '10000.00', transportExcess: '10000.00', BONUS: '10000.00',
  }]);
});

test('bloqueia quando a identificação, a sequência ou o acumulado não reconciliam', () => {
  const [first, second] = inputs();
  expect(() => consolidateIrt(companyNif, [second], 'SIMPLIFIED')).toThrow(/sequência/);
  expect(() => consolidateIrt(companyNif, [first, { ...second, fiscal: { ...second.fiscal, inss: '01' } }], 'SIMPLIFIED')).toThrow(/difere/);
  expect(() => consolidateIrt(companyNif, [first, {
    ...second, calculation: { ...second.calculation,
      monthly: { ...(second.calculation.monthly as object), irtBase: '1.00' } },
  }], 'DETAILED')).toThrow(/não conciliam/);
  const oversized = Array.from({ length: 1002 }, (_, index) => ({ ...first, employeeId: String(index) }));
  expect(() => consolidateIrt(companyNif, oversized, 'DETAILED')).toThrow(/1.001 trabalhadores/);
});

test('grava da linha cinco em diante, mantém texto, listas, estilos e cabeçalho original', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'irt-export-'));
  try {
    const ns = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
    const rel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
    const auxiliary = `<worksheet xmlns="${ns}"><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="inlineStr"><is><t>LUANDA</t></is></c><c r="C1" t="inlineStr"><is><t>001</t></is></c></row></sheetData></worksheet>`;
    const target = 'xl/worksheets/main.xml';
    const workbook = {
      'xl/workbook.xml': `<workbook xmlns="${ns}" xmlns:r="${rel}"><sheets><sheet name="Mapa" r:id="rId1"/><sheet name="Localidades" state="hidden" r:id="rId2"/></sheets></workbook>`,
      'xl/_rels/workbook.xml.rels': `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${rel}/worksheet" Target="worksheets/main.xml"/><Relationship Id="rId2" Type="${rel}/worksheet" Target="worksheets/loc.xml"/></Relationships>`,
      'xl/sharedStrings.xml': `<sst xmlns="${ns}"><si><t>LUANDA</t></si></sst>`,
      'xl/worksheets/loc.xml': auxiliary,
      [target]: `<worksheet xmlns="${ns}"><dimension ref="F4:F5"/><sheetData><row r="4"><c r="F4" t="inlineStr"><is><t>Base</t></is></c></row><row r="5"><c r="F5" s="1"/></row></sheetData><dataValidations count="1"><dataValidation sqref="E5:E1005"/></dataValidations></worksheet>`,
    };
    await writeFile(join(dir, 'original.xlsx'), zipSync(Object.fromEntries(Object.entries(workbook).map(([path, body]) => [path, strToU8(body)]))));
    const manifestPath = join(dir, 'models.json');
    const model = { file: 'original.xlsx', sheet: 'Mapa',
      locations: [{ sheet: 'Localidades', firstRow: 1, lastRow: 1, province: 'A', municipality: 'B', municipalityValue: 'C' }] };
    await writeFile(manifestPath, JSON.stringify({
      DETAILED: { ...model, columns: Object.fromEntries(irtFields.DETAILED.map((field, index) => [String.fromCharCode(65 + index), field])) },
      SIMPLIFIED: { ...model, columns: { A: 'name', B: 'nif', C: 'inss', D: 'province', E: 'municipality', F: 'effectiveBase',
        G: 'exemptBenefits', H: 'otherTaxable', I: 'gross', J: 'inssBase', K: 'inssEmployee', L: 'irtBase', M: 'irt' } },
    }));
    const rows = consolidateIrt(companyNif, inputs(), 'SIMPLIFIED');
    await expect(renderIrtWorkbook(companyNif, month, 'SIMPLIFIED', rows, false, manifestPath)).rejects.toThrow(/fora da lista/);
    const output = unzipSync(await renderIrtWorkbook(companyNif, month, 'SIMPLIFIED', rows, true, manifestPath));
    const sheet = strFromU8(output[target]);
    expect(sheet).toContain('<c r="A1" t="inlineStr"><is><t>1234567890</t>');
    expect(sheet).toContain('<c r="A2" t="inlineStr"><is><t>2026-11</t>');
    expect(sheet).toContain('<c r="F4" t="inlineStr"><is><t>Base</t>');
    expect(sheet).toContain('<c r="A5" t="inlineStr"><is><t>=Ana &amp; José</t>');
    expect(sheet).toContain('<c r="C5" t="inlineStr"><is><t>001</t>');
    expect(sheet).toContain('<c r="E5" t="inlineStr"><is><t>001</t>');
    expect(sheet).toContain('<c r="F5" s="1" t="n"><v>100000.00</v>');
    expect(sheet).toContain('<dimension ref="A1:M5"/>');
    expect(sheet).toContain('sqref="E5:E1005"');
    expect(strFromU8(output['xl/worksheets/loc.xml'])).toBe(auxiliary);
    expect(strFromU8(output['xl/workbook.xml'])).toBe(workbook['xl/workbook.xml']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('preenche o modelo detalhado A2.1 recebido e preserva as folhas auxiliares', async () => {
  const directory = join(__dirname, '../../../resources/irt');
  const original = unzipSync(await readFile(join(directory, 'irt-a2.1-detalhado.xlsx')));
  const rows = consolidateIrt(companyNif, inputs(), 'DETAILED');
  const exported = unzipSync(await renderIrtWorkbook(companyNif, month, 'DETAILED', rows, true, join(directory, 'models.json')));
  const target = strFromU8(exported['xl/worksheets/sheet1.xml']);
  expect(target).toMatch(/<c r="D5" s="\d+" t="inlineStr"><is><t>LA<\/t>/);
  expect(target).toMatch(/<c r="E5" s="\d+" t="inlineStr"><is><t>LUANDA<\/t>/);
  expect(target).toMatch(/<c r="M5" s="\d+" t="inlineStr"><is><t>S<\/t>/);
  expect(target).toMatch(/<c r="N5" s="\d+" t="n"><v>20000\.00<\/v>/);
  expect(target).toMatch(/<c r="X5" s="\d+" t="n"><v>0\.00<\/v>/);
  expect(target).toMatch(/<c r="AD5" s="\d+" t="n"><v>124300\.00<\/v>/);
  expect(target).toMatch(/<c r="J5" s="\d+"\/>/);
  expect(target).toContain('sqref="M5:M1005 AE5:AE1005 AB5:AB1005 Z6:Z1005 Z5"');
  for (const part of ['xl/worksheets/sheet2.xml', 'xl/worksheets/sheet3.xml', 'xl/workbook.xml',
    'xl/sharedStrings.xml', 'xl/styles.xml', 'xl/media/image1.emf']) {
    expect(Buffer.from(exported[part]).equals(Buffer.from(original[part]))).toBe(true);
  }
});

test('preenche o Excel simplificado recebido a partir da linha 5, com IRT zero e positivo', async () => {
  const directory = join(__dirname, '../../../resources/irt');
  const original = unzipSync(await readFile(join(directory, 'irt-a2.1-simplificado.xlsx')));
  const [zero] = consolidateIrt(companyNif, inputs(), 'SIMPLIFIED');
  const [positive] = consolidateIrt(companyNif, inputs('300000.00'), 'SIMPLIFIED');
  const rows = [zero, { ...positive, nif: '001234567AC', name: 'Maria' }];
  const manifest = join(directory, 'models.json');
  await expect(renderIrtWorkbook(companyNif, month, 'SIMPLIFIED', rows, false, manifest)).rejects.toThrow(/fora da lista/);
  const exported = unzipSync(await renderIrtWorkbook(companyNif, month, 'SIMPLIFIED', rows, true, manifest));
  const target = strFromU8(exported['xl/worksheets/sheet1.xml']);
  const text = (address: string, value: string) =>
    expect(target).toMatch(new RegExp(`<c r="${address}" s="\\d+" t="inlineStr"><is><t>${value}</t>`));
  const number = (address: string, value: string) =>
    expect(target).toMatch(new RegExp(`<c r="${address}" s="\\d+" t="n"><v>${value.replace('.', '\\.')}</v>`));
  text('A1', companyNif);
  text('A2', month);
  text('A5', '001234567AB');
  text('C5', '001');
  text('D5', 'LA');
  text('E5', 'LUANDA');
  text('K5', 'N');
  text('N5', 'N');
  for (const [address, value] of Object.entries({
    F5: '100000.00', G5: '60000.00', H5: '30000.00', I5: '190000.00', J5: '190000.00',
    L5: '5700.00', M5: '124300.00', O5: '0.00', O6: '52727.00',
  })) number(address, value);
  const before = strFromU8(original['xl/worksheets/sheet1.xml']);
  expect(target.match(/<row r="(?:3|4)"[^>]*>[\s\S]*?<\/row>/g)).toEqual(before.match(/<row r="(?:3|4)"[^>]*>[\s\S]*?<\/row>/g));
  expect(target).toContain('N5:N1005');
  for (const part of Object.keys(original).filter(path => path !== 'xl/worksheets/sheet1.xml'))
    expect(Buffer.from(exported[part]).equals(Buffer.from(original[part]))).toBe(true);
});
