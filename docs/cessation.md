# Cessação contratual e direitos brutos

A API em `/api/v1/contract-cessations` requer autenticação, empresa activa e permissão `cessation:manage`. A migração concede a permissão aos perfis de administrador e RH. Use `AAAA-MM-DD` para datas e texto decimal como `"300000.00"` para montantes, percentagens e dias fraccionados.

| Operação | Pedido |
| --- | --- |
| Consultar fontes e limites | `GET /:employeeId/:endDate/context` |
| Recuperar a última preparação | `GET /:employeeId/:endDate` |
| Recuperar uma revisão específica | `GET /:employeeId/:endDate?revision=1` |
| Confirmar, calcular e gravar revisão | `PUT /:employeeId/:endDate` |

O contexto devolve as fontes actuais em `sources`, a contagem de serviço em `service` e a última revisão em `revision` (0 na primeira gravação). Confirme a data de admissão e os dados da base histórica em vigor no último dia do vínculo. A selecção ignora linhas de salário nulo e vigências futuras. Uma gravação com revisão ou fontes desactualizadas devolve HTTP 409.

Exemplo de corpo para a primeira gravação:

```json
{
  "expectedRevision": 0,
  "confirmedSources": {
    "admissionDate": "2021-01-01",
    "salaryHistoryId": 42,
    "base": "300000.00"
  },
  "input": {
    "reason": "OBJECTIVE_CAUSE",
    "effectiveMonths": 3,
    "documentationBasis": "Procedimento conferido segundo a acta e a folha de acerto.",
    "documents": ["Acta 7/2026", "Folha de acerto 3/2026"],
    "confirmations": {
      "procedure": true,
      "seniority": true,
      "effectiveService": true,
      "vacation": true,
      "paymentsReconciled": true,
      "notice": true,
      "documents": true
    },
    "vacation": {
      "vestedDays": "0",
      "proportionalDays": "6.00",
      "dailyValue": "10000.00",
      "dailyValueBasis": "Valor diário apurado na folha de acerto validada."
    },
    "vacationGratuity": { "percentage": "50.00", "paid": "0.00" },
    "christmasGratuity": { "percentage": "50.00", "paid": "0.00" },
    "unpaidGrossWages": "0.00",
    "otherCredits": "0.00",
    "noticeToWorker": "0.00",
    "employerCredit": "0.00"
  }
}
```

| Código do motivo | Parcela automática de compensação ou indemnização |
| --- | --- |
| `OBJECTIVE_CAUSE` | Uma base por ano até cinco e meia base por ano adicional |
| `INSOLVENCY_OR_EXTINCTION` | Meia base por ano |
| `UNLAWFUL_OR_RECOGNIZED_INDIRECT_DISMISSAL` | Uma base por ano, com mínimo de três bases |
| `SPECIFIC_NON_REINSTATEMENT` | Meia base por ano |
| `WRITTEN_AGREEMENT` | Valor introduzido em `agreementAmount` |
| `WORKER_RESIGNATION`, `CONFIRMED_END_OF_TERM`, `CONFIRMED_DISCIPLINARY_DISMISSAL` | Zero |

O último dia do vínculo conta para os aniversários mensais. A partir de três meses remanescentes, a antiguidade para indemnização conta mais um ano. Cada gratificação é calculada pela base multiplicada pela percentagem confirmada e por meses efectivos divididos por 12. O valor devido é a diferença positiva após abatimento do já pago na mesma gratificação. O excesso pago e o crédito do empregador são apresentados em campos próprios. O valor diário das férias tem fundamento próprio. Os dois dias sugeridos por mês não substituem os dias de férias confirmados. [Lei n.º 12/2023, arts. 307.º–311.º](https://www.lgt.gov.ao/wp-content/themes/Lei%20Geral%20do%20Trabalho/assets/pdf/Livro%20da%20Lei%20Geral%20do%20Trabalho.pdf#page=160)

Os documentos são referências de suporte introduzidas pelo responsável. Cada gravação cria uma memória bruta imutável com entradas, resultado, fontes, autor e versão do cálculo. Reabra o contexto, reconfirme os dados e grave uma nova revisão para recalcular. Esta operação prepara valores brutos para conferência humana, sem efeitos no contrato, folha salarial ou pagamentos.

## Liquidação fiscal e PDF

Use a mesma empresa, trabalhador e último dia de vínculo da preparação bruta. A competência `month` tem o formato `2026-MM` e deve estar inteiramente coberta por uma regra publicada compatível com o motor de 2026.

| Operação | Pedido |
| --- | --- |
| Calcular em pré-visualização | `POST /:employeeId/:endDate/net/preview` |
| Gravar o líquido | `POST /:employeeId/:endDate/net` |
| Exportar PDF da revisão actual | `GET /:employeeId/:endDate/net/pdf?revision=2` |

Envie `expectedRevision` igual à revisão actual e `input` com os campos abaixo. A gravação recebe também `calculationHash`, devolvido na `fiscalMemory` da pré-visualização. A operação revalida as fontes, recalcula e cria uma revisão imutável com o tipo `NET_CESSATION`. Se a preparação ou os fechos do trabalhador mudarem, volte a pré-visualizar e gravar antes de exportar.

```json
{
  "expectedRevision": 1,
  "input": {
    "month": "2026-03",
    "taxTreatment": "NORMAL_GROUP_A",
    "regime": "GENERAL",
    "confirmations": {
      "period": true,
      "nature": true,
      "completePriorHistory": true,
      "noDuplicateCredits": true
    },
    "excludedCases": {
      "personalExemption": false,
      "specialTaxDecision": false,
      "garnishment": false,
      "previouslyDeclaredWages": false,
      "splitCompetences": false
    },
    "otherCredits": { "type": "NONE" },
    "otherDeductions": { "amount": "0.00" }
  }
}
```

O regime pode ser `GENERAL` ou `RETIRED` e deve coincidir com os fechos anteriores. Para outros créditos positivos, use `REMUNERATION` ou `DOCUMENTED_TRAVEL_REIMBURSEMENT` com `evidence` de pelo menos 10 caracteres. Salários vencidos positivos exigem `unpaidWagesEvidence` com a origem e a conciliação dos valores declarados. Outros descontos positivos exigem `authorization` com fundamento e autorização. As confirmações dependem da conferência pelo responsável, incluindo declarações feitas fora da aplicação.

O cálculo reconstrói os acumulados a partir das rubricas dos fechos do trabalhador. Uma entrada do trabalhador em processamento não fechado e não anulado bloqueia a operação. O INSS e o IRT adicionais são a diferença entre o total recalculado da competência e as retenções já conciliadas. [Lei do OGE de 2026 e tabela de IRT](https://www.ucm.minfin.gov.ao/cs/groups/public/documents/document/aw41/mje2/~edisp/minfin5216784.pdf#page=13) · [Regime contributivo, Decreto Presidencial n.º 227/18](https://portal.inss.gov.ao/wp-content/uploads/2021/10/227_18.pdf#page=13)

Os outros descontos ficam limitados a 25% do líquido após INSS do trabalhador e IRT, truncado ao cêntimo. O PDF discrimina as bases e deduções. A liquidação é independente da folha, dos recibos, dos mapas fiscais e dos pagamentos.
