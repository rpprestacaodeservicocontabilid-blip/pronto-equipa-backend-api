import { execFile } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { AppError, ConflictError } from '../../../shared/errors/app.error';
import type { BaiExport } from '../domain/bai-export';

const xlsSignature = Buffer.from('d0cf11e0a1b11ae1', 'hex');
const bundledTemplate = resolve(__dirname, '../../../../resources/bai/PagamentosEmMassaTemplate.xls');
const defaultRenderer = process.platform === 'win32'
  ? resolve(__dirname, '../../../../resources/bai/renderer/target/bai-renderer.jar')
  : '/opt/prontoequipas/bai-renderer.jar';

export async function renderBaiWorkbook(data: BaiExport) {
  const template = process.env.PAYROLL_BAI_TEMPLATE_FILE?.trim() || bundledTemplate;
  const renderer = process.env.PAYROLL_BAI_RENDERER_FILE || defaultRenderer;
  if (data.beneficiaries.length > 65_535)
    throw new ConflictError('O modelo XLS BIFF8 admite até 65.535 beneficiários.');
  const unavailable = () => new AppError('O modelo BAI ou o gerador XLS está indisponível ou é incompatível.', 503, 'BAI_TEMPLATE_INVALID');
  const [source, application] = await Promise.all([stat(template), stat(renderer)]).catch(() => { throw unavailable(); });
  if (!source.isFile() || source.size > 16 * 1024 * 1024 || !application.isFile()) throw unavailable();
  const values = [data.nib, data.paymentDate, data.reference, String(data.beneficiaries.length),
    ...data.beneficiaries.flatMap(row => [row.iban, row.amount, row.name, row.reference, row.email])];
  const input = values.map(value => Buffer.from(value, 'utf8').toString('base64')).join('\n') + '\n';
  return new Promise<Buffer>((done, reject) => {
    const process = execFile('java', ['-Xmx256m', '-XX:+ExitOnOutOfMemoryError', '-Djava.awt.headless=true', '-jar', renderer, template],
      { encoding: 'buffer', maxBuffer: 32 * 1024 * 1024, timeout: 30_000, windowsHide: true }, (error, output) => {
        if (error || !output.subarray(0, xlsSignature.length).equals(xlsSignature)) return reject(unavailable());
        done(output);
      });
    process.stdin?.on('error', () => undefined);
    process.stdin?.end(input);
  });
}
