import { renderFormalDocument } from '../../../shared/infrastructure/documents/formal-document';
import { tabularXlsx } from '../../payroll/infrastructure/payroll-export';
import type { RentView } from './sequelize-rent';

const count = (value: number, single: string, plural: string) => `${value} ${value === 1 ? single : plural}`;
const date = (value: string) => value.split('-').reverse().join('/');
const amount = (value: string) => {
  const [whole, fraction = ''] = value.split('.');
  return `${whole.replace(/\B(?=(\d{3})+(?!\d))/g, ' ')},${fraction.padEnd(2, '0')} Kz`;
};

export function rentXlsx(view: RentView) {
  const { snapshot, pending, status, delivery } = view;
  const { company, period, year, workers, centers } = snapshot;
  const centerNames = new Map(centers.map(center => [center.id, center.name]));
  const workerNames = new Map(workers.map(worker => [worker.id, worker.name]));
  const fields = [['Campo', 'Valor'], ['Empresa', company.name], ['Ano', year], ['Início', period.start], ['Fim', period.end],
    ['Estado', status], ['Demonstração', company.demo ? 'Sim' : 'Não'], ['NIF', company.nif], ['NISS', company.niss],
    ['Morada', company.address], ['E-mail', company.email], ['Telefone', company.phone],
    ['Província no cadastro', company.provinceName], ['Código de província', company.provinceCode],
    ['Município no cadastro', company.municipalityName], ['Código de município', company.municipalityCode],
    ['Centro de emprego INEFOP', company.employmentCenterCode], ['Trabalhadores', workers.length], ['Centros', centers.length],
    ['Pendências', pending.length], ['Revisão', view.revision], ['Entrega declarada em', delivery?.date],
    ['Referência declarada', delivery?.reference]];
  const siteRows = [['Centro', 'Morada', 'Província no cadastro', 'Código de província', 'Município no cadastro',
    'Código de município', 'Código de actividade', 'Telefone', 'E-mail', 'Instrumento', 'Caixa postal', 'Trabalhadores'],
    ...centers.map(center => [center.name, center.address, center.provinceName, center.provinceCode, center.municipalityName,
      center.municipalityCode, center.activityCode, center.phone, center.email, center.instrument, center.postalCode, center.workerCount])];
  const workerRows = [['Trabalhador', 'Matrícula', 'Arquivado', 'NIF', 'NISS', 'Nascimento', 'Admissão', 'Saída', 'Morada',
    'Nacionalidade no cadastro', 'Código de nacionalidade', 'Nacionalidade angolana', 'Província no cadastro',
    'Código de província', 'Município no cadastro', 'Código de município', 'Código de género', 'Código de estado civil',
    'Código de escolaridade', 'Tipo de documento', 'Código de documento', 'N.º de documento', 'Emissão', 'Validade',
    'N.º de visto de trabalho', 'Categoria no histórico', 'Código de categoria', 'Código de situação profissional',
    'Função no histórico', 'Código de função', 'Centro físico', 'Data de referência salarial',
    'Salário contratual (Kz)', 'Fonte salarial', 'Fundamento salarial', 'Remuneração total (Kz)', 'Total confirmado'],
  ...workers.map(worker => [worker.name, worker.employeeNumber, worker.archived ? 'Sim' : 'Não', worker.nif, worker.niss,
    worker.birthDate, worker.admissionDate, worker.terminationDate, worker.address, worker.nationalityName,
    worker.nationalityCode, worker.angolanNationality === undefined ? '' : worker.angolanNationality ? 'Sim' : 'Não',
    worker.provinceName, worker.provinceCode, worker.municipalityName, worker.municipalityCode, worker.genderCode,
    worker.maritalStatusCode, worker.educationCode, worker.document?.kind, worker.document?.code, worker.document?.number,
    worker.document?.issuedOn, worker.document?.expiresOn, worker.document?.visaNumber, worker.jobCategory, worker.categoryCode,
    worker.employmentStatusCode, worker.jobTitle, worker.functionCode, worker.centerId && centerNames.get(worker.centerId),
    worker.referenceDate, worker.contractSalary, worker.salaryHistoryId ?? '', worker.contractSalaryEvidence,
    worker.totalRemuneration, worker.totalConfirmed === true ? 'Sim' : 'Não'])];
  const annexes = [['Titular', 'Tipo de anexo', 'Ficheiro', 'Identificador', 'Versão'],
    ...snapshot.attachments.map(item => [company.name, item.kind, item.name, item.documentId, item.versionId]),
    ...workers.flatMap(worker => worker.attachments.map(item => [worker.name, item.kind, item.name, item.documentId, item.versionId]))];
  const pendencies = [['Área', 'Titular', 'Campo', 'Pendência'],
    ...pending.map(item => [({ COMPANY: 'Empresa', CENTER: 'Centro', WORKER: 'Trabalhador' })[item.scope],
      item.id ? (workerNames.get(item.id) ?? centerNames.get(item.id) ?? item.id) : company.name, item.field, item.message])];
  return tabularXlsx(Object.entries({ Empresa: fields, Centros: siteRows, Trabalhadores: workerRows, Anexos: annexes, Pendências: pendencies })
    .map(([name, rows]) => {
      const strings = rows.map(row => row.map(value => String(value ?? '')));
      const widths = strings[0].map((label, column) => strings.reduce((size, row) =>
        Math.max(size, Math.min(65, (row[column]?.length ?? 0) + 2)), Math.max(14, label.length + 2)));
      return { name, rows: strings, widths };
    }));
}

export function rentPdf(view: RentView) {
  const { snapshot, pending, status, delivery } = view;
  const centers = new Map(snapshot.centers.map(center => [center.id, center.name]));
  const issues = new Map<string | undefined, string[]>();
  for (const item of pending) {
    const list = issues.get(item.id) ?? [];
    list.push(item.message);
    issues.set(item.id, list);
  }
  const issueText = (id?: string) => (issues.get(id) ?? []).join('\n');
  return renderFormalDocument({
    title: `RENT anual ${snapshot.year} - Mapa de apoio`,
    body: [
      snapshot.company.name,
      `Período ${date(snapshot.period.start)} a ${date(snapshot.period.end)}\n` +
        [count(snapshot.workers.length, 'trabalhador', 'trabalhadores'), count(snapshot.centers.length, 'centro físico', 'centros físicos'),
          count(pending.length, 'pendência', 'pendências')].join(' • '),
      status === 'DELIVERY_DECLARED' && delivery ? `Entrega declarada em ${date(delivery.date)} • Referência ${delivery.reference}`
        : status === 'READY' ? 'Preparação revista' : 'Preparação em curso',
      ...(issueText() ? ['Pendências da empresa', issueText()] : []),
      'Centros físicos',
      ...snapshot.centers.map(center => [`${center.name ?? 'Centro sem designação'} • ${count(center.workerCount, 'trabalhador', 'trabalhadores')}`,
        center.address, issueText(center.id)].filter(Boolean).join('\n')),
      'Trabalhadores',
      ...snapshot.workers.map(worker => [
        `${worker.name} • ${worker.employeeNumber}${worker.archived ? ' • Arquivado' : ''}`,
        `Local de trabalho ${(worker.centerId && centers.get(worker.centerId)) || 'por atribuir'} • Referência salarial ${date(worker.referenceDate)}`,
        `Salário contratual ${worker.contractSalary ? amount(worker.contractSalary) : 'por apurar'} • ` +
          `Remuneração total ${worker.totalRemuneration ? amount(worker.totalRemuneration) : 'por confirmar'}`,
        issueText(worker.id),
      ].filter(Boolean).join('\n')),
    ],
    place: `Revisão ${view.revision}`,
    signature: ['Preparação interna para conferência.'],
  }, 'PDF');
}
