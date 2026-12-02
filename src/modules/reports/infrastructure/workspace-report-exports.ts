import { renderFormalDocument } from '../../../shared/infrastructure/documents/formal-document';
import { tabularXlsx } from '../../payroll/infrastructure/payroll-export';
import type { centerCostTotals, payrollTotals } from '../domain/workspace-analytics';
import type { WorkspaceReport } from './adapters/sequelize-workspace-reports';

const metrics = [
  ['runs', 'Processamentos'], ['workers', 'Trabalhadores distintos'], ['resultCount', 'Entradas'],
  ['grossAmount', 'Bruto'], ['employeeInss', 'INSS trabalhador'], ['employerInss', 'INSS patronal'], ['irt', 'IRT'],
  ['deductionsAmount', 'Descontos'], ['netAmount', 'Líquido da folha'], ['personnelCost', 'Custo'],
  ['payable', 'Líquido a pagar em fechos'], ['paid', 'Pago em fechos'], ['balance', 'Saldo em fechos'],
] as const;
const values = (totals: ReturnType<typeof payrollTotals>) => metrics.map(([key]) => String(totals[key]));
const amount = (value: string) => {
  const [whole, fraction] = value.split('.');
  return `${whole.replace(/\B(?=(\d{3})+(?!\d))/g, ' ')},${fraction} Kz`;
};
const payrollAmounts = (totals: ReturnType<typeof payrollTotals>) => {
  const labels = metrics.map(([key, label]) =>
    `${label} ${typeof totals[key] === 'number' ? totals[key] : amount(String(totals[key]))}`);
  return [labels.slice(0, 3), labels.slice(3, 7), labels.slice(7, 10), labels.slice(10)]
    .map(group => group.join(' • ')).join('\n');
};
const centerAmounts = (totals: ReturnType<typeof centerCostTotals>) =>
  `Trabalhadores distintos ${totals.workers} • Bruto ${amount(totals.grossAmount)}\n` +
  `INSS patronal ${amount(totals.employerInss)} • Custo ${amount(totals.personnelCost)}`;
const selection = (report: WorkspaceReport) => report.selection === 'CLOSED' ? 'Apenas fechados' : 'Calculados, aprovados e fechados';
const title = (report: WorkspaceReport) => report.kind === 'ANNUAL' ? `Visão salarial anual ${report.year}` : 'Custos por centro histórico';

export function workspaceReportXlsx(report: WorkspaceReport) {
  const meta = [['Campo', 'Valor'], ['Relatório interno', title(report)], ['Empresa', report.company.name],
    ['Início', report.period.from], ['Fim', report.period.to], ['Filtro', selection(report)],
    ['Unidades', `${report.unit} para valores e contagens para pessoas e processamentos`]];
  const tables: Record<string, string[][]> = { Relatório: meta };
  if (report.kind === 'ANNUAL') {
    tables.Totais = [['Competência', ...metrics.map(([, label], index) => index < 3 ? label : `${label} (AOA)`)],
      ...report.periods.map(period => [period.month, ...values(period)]), ['Total', ...values(report.totals)]];
    tables.Rubricas = [['Competência', 'Tipo', 'Rubrica', 'Total (AOA)'],
      ...report.rubrics.map(row => [row.month, row.type, row.code, row.amount])];
    tables.Detalhe = [['Competência', 'Processamento', 'Estado', 'Trabalhador', 'Identificador do trabalhador',
      'Tipo', 'Rubrica', 'Origem', 'Montante (AOA)'], ...report.detail.flatMap(row => row.lines.map(line =>
      [row.month, row.runId, row.status, row.employeeName ?? '', row.employeeId, line.type, line.code, line.sourceReference, line.amount]))];
  } else {
    tables.Centros = [['Centro histórico', 'Identificador', 'Trabalhadores distintos', 'Bruto (AOA)', 'INSS patronal (AOA)', 'Custo (AOA)'],
      ...report.centers.map(row => [row.name, row.centerId ?? '', String(row.workers), row.grossAmount, row.employerInss, row.personnelCost]),
      ['Total', '', String(report.totals.workers), report.totals.grossAmount, report.totals.employerInss, report.totals.personnelCost]];
  }
  return tabularXlsx(Object.entries(tables).map(([name, rows]) => ({
    name, rows, widths: rows[0].map((header, column) => rows.reduce((width, row) =>
      Math.max(width, Math.min(56, (row[column]?.length ?? 0) + 2)), Math.max(14, header.length + 2))),
  })));
}

export function workspaceReportPdf(report: WorkspaceReport) {
  return renderFormalDocument({
    title: title(report),
    body: [
      report.company.name,
      `Período ${report.period.from} a ${report.period.to}\nFiltro ${selection(report)}\nUnidades ${report.unit} e contagens`,
      ...(report.kind === 'ANNUAL'
        ? [`Totais\n${payrollAmounts(report.totals)}`, ...report.periods.map(period => `${period.month}\n${payrollAmounts(period)}\n${report.rubrics
          .filter(rubric => rubric.month === period.month).map(rubric => `${rubric.code} (${rubric.type}) ${amount(rubric.amount)}`).join('\n')}`)]
        : [`Totais\n${centerAmounts(report.totals)}`, ...report.centers.map(center => `${center.name}\n${centerAmounts(center)}`)]),
    ],
    place: 'Relatório interno de apoio à gestão.',
    signature: [],
  }, 'PDF');
}
