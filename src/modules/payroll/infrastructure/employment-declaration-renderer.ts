import { renderFormalDocument } from '../../../shared/infrastructure/documents/formal-document';
import type { DeclarationFormat, EmploymentDeclaration } from '../domain/employment-declaration';

function paragraphs(data: EmploymentDeclaration) {
  const date = (value: string) => value.split('-').reverse().join('/');
  const month = new Intl.DateTimeFormat('pt-AO', { month: 'long', year: 'numeric', timeZone: 'UTC' })
    .format(new Date(`${data.referenceMonth}-01T00:00:00Z`));
  const [whole, fraction] = data.net.split('.');
  const net = `${whole.replace(/\B(?=(\d{3})+(?!\d))/g, '.')},${fraction} Kz`;
  return {
    title: 'Declaração de vínculo laboral',
    body: [
      `A empresa ${data.employerName}, com NIF ${data.employerNif}, declara que ${data.employeeName}, com NIF ${data.employeeNif}, mantém vínculo laboral com a empresa desde ${date(data.admissionDate)} e exerce a função de ${data.job}.`,
      `A remuneração líquida apurada em ${month} foi de ${net}.`,
      `A presente declaração destina-se a ${data.purpose.replace(/[.!?]+$/, '')}.`,
    ],
    place: `${data.location}, ${date(data.issueDate)}`,
    signature: ['Responsável pela emissão', data.signatoryName, data.signatoryRole],
  };
}

export function renderEmploymentDeclaration(data: EmploymentDeclaration, format: DeclarationFormat) {
  return renderFormalDocument(paragraphs(data), format);
}
