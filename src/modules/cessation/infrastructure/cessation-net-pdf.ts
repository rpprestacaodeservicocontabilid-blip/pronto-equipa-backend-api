import { renderFormalDocument } from '../../../shared/infrastructure/documents/formal-document';
import { cents, money } from '../../payroll/domain/payroll-result';
import type { CessationFiscalMemory } from './sequelize-cessation-preparations';

const amount = (value: string) => {
  const [whole, fraction] = value.split('.');
  return `${whole.replace(/\B(?=(\d{3})+(?!\d))/g, ' ')},${fraction} Kz`;
};

export function renderCessationNetPdf(memory: CessationFiscalMemory, endDate: string, revision: number) {
  const { result, identity, input, rule } = memory;
  const { current, monthly, previous } = result;
  return renderFormalDocument({
    title: 'Liquidação de cessação contratual',
    body: [
      identity.company,
      `Trabalhador ${identity.worker}\nÚltimo dia do vínculo ${endDate.split('-').reverse().join('/')}`,
      `Competência ${input.month} • Grupo A • INSS ${input.regime === 'GENERAL' ? 'geral' : 'reformado'}`,
      `Bruto da cessação   ${amount(result.gross)}`,
      `Base de INSS das parcelas   ${amount(current.inssBase)}\n` +
        `Sujeito a IRT antes de INSS das parcelas   ${amount(current.irtSubject)}`,
      `Base de INSS anterior   ${amount(previous.inssBase)}\nBase de INSS acumulada   ${amount(monthly.inssBase)}`,
      `Matéria colectável de IRT anterior   ${amount(previous.irtBase)}\n` +
        `Matéria colectável de IRT acumulada   ${amount(monthly.irtBase)}`,
      `INSS adicional do trabalhador   ${amount(current.inssEmployee)}\n` +
        `INSS adicional da entidade empregadora   ${amount(current.inssEmployer)}\nIRT adicional   ${amount(current.irt)}`,
      `Após INSS e IRT   ${amount(result.afterTax)}\nOutros descontos   ${amount(result.otherDeductions)}`,
      `Líquido da cessação   ${amount(result.net)}`,
      `Custo adicional da entidade empregadora   ${amount(money(cents(result.gross) + cents(current.inssEmployer)))}`,
      `Crédito do empregador apurado à parte   ${amount(result.employerCredit)}`,
    ],
    place: `Revisão ${revision} • Regra fiscal ${rule.id} / ${rule.version}`,
    signature: ['Memória de cálculo independente para conferência.'],
  }, 'PDF');
}
