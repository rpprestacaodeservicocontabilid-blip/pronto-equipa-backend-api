import { buildInssTxt, consolidateInss } from '../../domain/inss-export';
import { consolidateIrt, type IrtModel } from '../../domain/irt-export';
import { renderIrtWorkbook } from '../irt-workbook';
import { loadMonthlyPayroll } from './sequelize-monthly-payroll-export';

export async function exportIrt(companyId: number, month: string, model: IrtModel, mapIngombota: boolean) {
  const { companyNif, entries } = await loadMonthlyPayroll(companyId, month, 'IRT');
  const rows = consolidateIrt(companyNif, entries, model);
  return { count: rows.length, buffer: await renderIrtWorkbook(companyNif, month, model, rows, mapIngombota) };
}

export async function exportInss(companyId: number, month: string) {
  const { inssRegistration, entries } = await loadMonthlyPayroll(companyId, month, 'INSS');
  const workers = consolidateInss(entries);
  return { count: workers.length, ...buildInssTxt(month, inssRegistration, workers) };
}
