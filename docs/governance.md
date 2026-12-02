# Regras legais, auditoria e assistente

## Validação administrativa

As rotas usam a empresa seleccionada na sessão e as permissões do perfil. Administração e RH podem consultar o histórico e preparar parâmetros. Só um administrador activo da empresa pode validar ou revogar.

| Operação | Rota |
| --- | --- |
| Listar parâmetros actuais ou criar um pendente | `GET /api/v1/legal-rules/parameters` ou `POST /api/v1/legal-rules/parameters` |
| Consultar as revisões de uma série | `GET /api/v1/legal-rules/parameters/:id` |
| Corrigir um pendente ou criar uma versão após revogação | `PUT /api/v1/legal-rules/parameters/:id` |
| Validar ou revogar | `POST /api/v1/legal-rules/parameters/:id/validate` ou `POST /api/v1/legal-rules/parameters/:id/revoke` |
| Conferir se IRT e INSS cobrem a competência | `GET /api/v1/legal-rules/parameters/eligibility?month=2026-12` |

O identificador da rota é o `seriesId`. Para criar, enviar `category` (`IRT`, `INSS` ou `OTHER`), `title`, `source`, `effectiveFrom` e, se houver, `effectiveTo`. As datas usam `AAAA-MM-DD`. Para rever, enviar `expectedRevision` e o objecto `parameter` com os mesmos campos. Para validar, enviar `expectedRevision`. A revogação também exige `reason`. Uma revisão divergente devolve conflito.

Registe e valide pelo menos um parâmetro de IRT e um de INSS com vigência que cubra a competência inteira antes de calcular, aprovar ou fechar o processamento definitivo. As tabelas publicadas do motor conservam a sua vigência e o seu próprio processo de publicação. Criar uma validação administrativa para outro ano não disponibiliza regras do motor para esse ano.

No Compose de produção, o serviço de migrações cria as tabelas e o serviço `grant-runtime` aplica as permissões de execução. Registe as validações efectivas por empresa antes de retomar os cálculos.

## Auditoria

Os eventos salariais distinguem preparação, alterações a rubricas, cálculo, aprovação, fecho, pagamentos, estornos e anulação. As operações registam o autor, a empresa, o instante, o identificador do registo e a alteração aplicável. As revisões disciplinares estão disponíveis em `GET /api/v1/disciplinary/:id/revisions?page=1&limit=25`. Para processos anteriores à migração, a primeira revisão disponível é a que existia na data da migração.

## Assistente empresarial

`POST /api/v1/ai-assistant/chat` é reservado a administração e RH com associação activa à empresa. Exemplo de pedido

```json
{"messages":[{"role":"user","parts":[{"type":"text","text":"Quantos trabalhadores activos temos?"}]}]}
```

O histórico admite até 30 mensagens, 8.000 caracteres por parte textual e 50.000 no total. A última mensagem tem de ser do utilizador. O contexto empresarial enviado contém apenas contagens agregadas do cadastro. A aplicação mascara identificadores conhecidos e padrões de dados pessoais no texto. Antes de enviar perguntas, retire dados pessoais livres que possam escapar à detecção. O assistente responde a perguntas e indica os procedimentos internos. Pagamentos, descontos, sanções e decisões laborais seguem as operações autorizadas da aplicação.

Configure no ambiente da API `AI_ASSISTANT_ENDPOINT` com o URL completo compatível com a API Responses, `AI_ASSISTANT_MODEL` e `AI_ASSISTANT_API_KEY` ou `AI_ASSISTANT_API_KEY_FILE`. Em produção o URL tem de usar HTTPS. Ao usar o ficheiro, monte-o como segredo no contentor da API. O pedido ao fornecedor tem `store: false`. A auditoria da aplicação guarda o identificador da consulta e a contagem de mensagens, sem o texto da pergunta ou da resposta. [Referência da API Responses](https://developers.openai.com/api/reference/resources/responses/methods/create)

## 26 Restrições e rastreabilidade

### Restrições em vigor no backend

| ID | Comportamento efectivo e consequência | Evidência |
| --- | --- | --- |
| LIM-001 | O cálculo mensal definitivo usa o perfil `ao-2026-trunc-rubrics-v7` para competências completas de 2026 em regime geral ou de reformado. O cadastro de um novo ano e as validações administrativas da empresa têm ciclos próprios. Estender o cálculo exige um perfil suportado e regras publicadas que cubram a nova competência. | [Perfil fiscal](../src/modules/payroll-engine/domain/rules/ao-2026.ts) · [Resolução e validação mensal](../src/modules/payroll/infrastructure/adapters/payroll-integrations.adapter.ts) |
| LIM-002 | O perfil de 2026 trunca ao cêntimo as contribuições de INSS e a parcela variável do IRT. As demais operações seguem a política prevista em cada cálculo. O tratamento dos subcêntimos é uma instrução do responsável pelo produto e a confirmação fiscal externa continua pendente. | [Cálculo de INSS e IRT](../src/modules/payroll-engine/domain/rules/ao-2026.ts) · [Política de precisão](../src/modules/payroll-engine/README.md#contrato-canónico-do-snapshot) |
| LIM-003 | O fluxo mensal exige admissão até ao primeiro dia, trabalhador activo e vínculo até ao último dia. Admissão a meio do mês, saída anterior ao último dia, suspensão e alterações de situação ou termos dentro do mês exigem tratamento próprio. Preparar a folha pode expor essas pendências antes da validação. | [Verificações da preparação](../src/modules/payroll/infrastructure/adapters/payroll-integrations.adapter.ts) |
| LIM-004 | Uma rubrica mensal de rescisão positiva é bloqueada. A cessação apura direitos brutos e líquido num fluxo separado. A revisão da cessação permanece nesse fluxo, sem lançamento automático em folha, recibos, ficheiros bancários ou mapas fiscais. | [Rubricas do perfil mensal](../src/modules/payroll-engine/domain/rules/ao-2026.ts) · [Memória de cessação](cessation.md) |
| LIM-005 | O construtor TXT do INSS escreve sempre `0027` no cabeçalho. A função de consulta de municípios existe à parte e devolve `0000` quando o catálogo não fornece um único código. O cabeçalho permanece fixo mesmo que o município tenha correspondência. | [Construtor e consulta de município](../src/modules/payroll/domain/inss-export.ts) |
| LIM-006 | O TXT do INSS e o IRT simplificado aceitam apenas o regime geral. Outros regimes exigem um destino compatível e validação própria. A existência de um cálculo salarial para reformado é independente da aceitação nesses dois formatos. | [INSS](../src/modules/payroll/domain/inss-export.ts) · [IRT](../src/modules/payroll/domain/irt-export.ts) |
| LIM-007 | A declaração de vínculo e os totais salariais dos resumos usam o líquido original do fecho. O recibo legado pode apresentar um líquido ajustado por desconto avulso confirmado. O painel mostra o líquido salarial e a posição a pagar em campos próprios. Compare o mesmo conjunto de fechos e a mesma base antes de conciliar valores. | [Declaração](../src/modules/payroll/infrastructure/adapters/sequelize-employment-declaration.ts) · [Recibos](../src/modules/payroll/infrastructure/adapters/sequelize-payroll-documents.ts) · [Painel](workspace-reports.md#painel) |
| LIM-008 | O saldo anual atribui o pedido de férias aprovado ao ano da data de início. Um pedido aprovado que atravesse Dezembro e Janeiro entra integralmente no saldo correspondente ao início. | [Apuramento do saldo anual](../src/modules/leave/infrastructure/persistence/repositories/sequelize-leave.repository.ts) |
| LIM-009 | O gerador admite até 240 prestações. Se a prestação fixa for insuficiente para liquidar o principal nesse limite, o pedido é rejeitado. A última prestação é ajustada ao remanescente. | [Gerador do plano de reembolso](../src/modules/loans/domain/services/repayment-plan-generator.service.ts) |
| LIM-010 | O RENT prepara dados, PDF, Excel e um pacote JSON interno. A data e a referência de entrega são declaradas pelo utilizador. O estado `DELIVERY_DECLARED` regista essa declaração. A submissão e o comprovativo de aceitação pertencem ao INEFOP. | [Preparação e declaração de entrega do RENT](rent.md) |
| LIM-011 | A ficha valida a estrutura do IBAN. BAI, IRT e INSS acrescentam as condições de formato do respectivo destino, incluindo prefixos ou larguras específicas. Titularidade, existência cadastral e aceitação dependem da entidade destinatária. | [IBAN da ficha](../src/shared/utils/angolan-iban.ts) · [BAI](../src/modules/payroll/domain/bai-export.ts) · [IRT](../src/modules/payroll/domain/irt-export.ts) · [INSS](../src/modules/payroll/domain/inss-export.ts) |

### Fontes de implementação por módulo

Os links apontam para os ficheiros deste backend. Para apurar o comportamento, siga a entrada em [rotas da API](../src/main/routes.ts), a regra no serviço e a migração aplicável ao motor de base de dados. Quando migrações sucessivas redefinem a mesma função, vista ou trigger, prevalece a última definição aplicada que o altera nesse dialecto. Consulte o [inventário de migrações](migrations-inventory.md) e o estado das migrações do ambiente quando houver diferença entre o repositório e a instalação.

| Módulo | Fontes principais |
| --- | --- |
| Permissões, empresas e cadastro | [Permissões de empresa](../src/modules/authorization/infrastructure/persistence/sequelize-tenant-permission-checker.ts) · [Perfis de acesso](../src/modules/tenancy/infrastructure/persistence/repositories/sequelize-company-access-preferences.ts) · [Cadastro e histórico](../src/modules/employees/infrastructure/persistence/repositories/sequelize-employee.repository.ts) · [Expansão do cadastro](../src/infra/database/migrations/20261130000003-expand-company-and-employee-records.js) |
| Contratos e férias | [Contratos e renovação](../src/modules/contracts/infrastructure/persistence/repositories/sequelize-contract.repository.ts) · [Vínculo entre renovações](../src/infra/database/migrations/20261130000004-link-contract-renewals.js) · [Dias úteis](../src/modules/leave/domain/services/leave-days-calculator.service.ts) · [Saldo e ano](../src/infra/database/migrations/20261130000005-add-leave-balance-year.js) |
| Documentos e alertas | [Fluxo de documentos](../src/modules/documents/application/use-cases/documents-application.service.ts) · [Armazenamento privado](../src/modules/documents/infrastructure/storage/s3-document-storage.adapter.ts) · [Validade documental](../src/modules/documents/domain/document-validity.ts) |
| Faltas | [Registo e conferência](../src/modules/attendance/infrastructure/persistence/repositories/sequelize-absence.repository.ts) · [Cálculo do desconto](../src/modules/payroll-engine/domain/calculators/absence-deduction.calculator.ts) |
| Subsídios e Natal | [Rubricas recorrentes](../src/modules/salary-structure/domain/recurring-allowance.ts) · [Complemento anual](../src/modules/payroll/domain/annual-complement.ts) · [Preparação e lote](../src/modules/payroll/application/use-cases/payroll-preparation.service.ts) |
| Empréstimos | [Plano de prestações](../src/modules/loans/domain/services/repayment-plan-generator.service.ts) · [Movimentos e fecho salarial](../src/modules/loans/infrastructure/persistence/repositories/sequelize-loans.repository.ts) · [Evidência salarial](../src/infra/database/migrations/20261130000009-add-loan-payroll-evidence.js) |
| Preparação anual e processamento | [Sequência e anos](../src/infra/database/migrations/20261130000010-add-payroll-years-and-monthly-sequence.js) · [Preparação salarial](../src/modules/payroll/application/use-cases/payroll-preparation.service.ts) · [Fluxo do processamento](../src/modules/payroll/application/use-cases/payroll-workflow.service.ts) |
| Cálculo fiscal e precisão | [Motor de cálculo](../src/modules/payroll-engine/domain/services/payroll-calculation.service.ts) · [Perfil fiscal de 2026](../src/modules/payroll-engine/domain/rules/ao-2026.ts) · [Dinheiro e quantização](../src/modules/payroll-engine/domain/value-objects/money.vo.ts) · [Publicação das regras](legal-rules.md) |
| Fecho, anulação e pagamentos | [Fluxo e trilho do fecho](../src/modules/payroll/application/use-cases/payroll-workflow.service.ts) · [Evidência de anulação](../src/infra/database/migrations/20261130000013-payroll-annulment-evidence.js) · [Movimentos registados e estornos](../src/modules/payments/infrastructure/persistence/repositories/recorded-payroll-payments.ts) |
| Recibos e mapas | [Recibos e fechos](../src/modules/payroll/infrastructure/adapters/sequelize-payroll-documents.ts) · [Ajustes do legado](../src/modules/loans/infrastructure/persistence/repositories/legacy-payroll-adjustments.ts) · [Consolidação mensal](../src/modules/payroll/domain/monthly-payroll-export.ts) · [IRT Excel](../src/modules/payroll/infrastructure/irt-workbook.ts) · [INSS TXT](../src/modules/payroll/domain/inss-export.ts) · [BAI XLS](../src/modules/payroll/infrastructure/bai-workbook.ts) |
| Declaração de vínculo | [Leitura dos fechos originais](../src/modules/payroll/infrastructure/adapters/sequelize-employment-declaration.ts) · [Validação da declaração](../src/modules/payroll/domain/employment-declaration.ts) |
| Processos disciplinares | [Regras e calendário](../src/modules/disciplinary/domain/disciplinary-case.ts) · [Tramitação e revisões](../src/modules/disciplinary/infrastructure/sequelize-disciplinary-cases.ts) · [Documentos](../src/modules/disciplinary/domain/disciplinary-documents.ts) |
| Cessação bruta e líquida | [Direitos brutos](../src/modules/cessation/domain/gross-cessation.ts) · [Líquido](../src/modules/cessation/domain/net-cessation.ts) · [Persistência e revisão](../src/modules/cessation/infrastructure/sequelize-cessation-preparations.ts) |
| RENT | [Regras, códigos e pendências](../src/modules/rent/domain/rent.ts) · [Persistência e entrega declarada](../src/modules/rent/infrastructure/sequelize-rent.ts) |
| Painel e relatórios | [Relatórios da área de trabalho](../src/modules/reports/infrastructure/adapters/sequelize-workspace-reports.ts) · [Totais, centros históricos e saldos](../src/modules/reports/infrastructure/adapters/sequelize-salary-analytics.ts) · [Filtros e saídas](workspace-reports.md) |
| Regras legais, auditoria e assistente | [Parâmetros da empresa](../src/modules/legal-rules/infrastructure/persistence/sequelize-administrative-parameters.ts) · [Histórico e permissões](../src/infra/database/migrations/20261201000005-add-administrative-governance.js) · [Auditoria](audit-deployment.md) · [Limites e anonimização do assistente](../src/modules/ai-assistant/domain/company-chat.ts) · [Rota empresarial](../src/modules/ai-assistant/presentation/routes/company-chat.routes.ts) |

Na folha definitiva, o desconto da base por falta usa a fórmula horária `B × 12 × A ÷ (52 × S)`, com base mensal `B`, minutos de ausência conferidos `A` e minutos semanais contratuais `S`. O cálculo quantiza o total mensal ao cêntimo. Os dias úteis da ficha intervêm nos subsídios por presença. A regra antiga por dias úteis referida na especificação de origem serve de contexto histórico. Para identificar se uma folha pode avançar, consulte os bloqueios do fluxo definitivo e a versão da sua memória. [Cálculo vigente das faltas](../src/modules/payroll-engine/domain/calculators/absence-deduction.calculator.ts) · [Fluxo salarial definitivo](payroll.md)

### Referências legais e de formato

- Lei Geral do Trabalho, Lei n.º 12/23, e Rectificação n.º 2/24. [Publicação da LGT no MAPTSS](https://www.maptss.gov.ao/wp-content/uploads/2024/06/Lei-Geral-do-Trabalho-2023.pdf) · [Rectificação no MAPTSS](https://www.maptss.gov.ao/wp-content/uploads/2024/10/rectificacao-n-o-2-24-de-01-de-marco_assembleia-nacional_lex-ao.pdf)
- Tabela de IRT de 2026, Anexo I da Lei n.º 14/25. Código do IRT, Lei n.º 18/14, com as alterações da Lei n.º 28/20. [Diário da República com o OGE 2026](https://www.ucm.minfin.gov.ao/cs/groups/public/documents/document/aw41/mje2/~edisp/minfin5216784.pdf#page=13) · [Diplomas de IRT no Portal do Contribuinte](https://portaldocontribuinte.minfin.gov.ao/legislacao)
- Contribuições para a protecção social obrigatória, Decreto Presidencial n.º 227/18. [Publicação indicada pelo INSS](https://portal.inss.gov.ao/wp-content/uploads/2021/10/227_18.pdf) · [Catálogo do MAPTSS](https://dashboard.maptss.gov.ao/legislacao/)
- RENT. [Guia de submissão do INEFOP](https://inefop.gov.ao/quick-guides/Submit_RENT.pdf) · [Guia técnico da API RENT](https://inefop.gov.ao/quick-guides/Submit_Map_Rent_API.pdf)
- IRT A2.1. Os modelos recebidos e usados estão em `resources/irt`. [Detalhado](../resources/irt/irt-a2.1-detalhado.xlsx) · [Simplificado](../resources/irt/irt-a2.1-simplificado.xlsx) · [Configuração dos modelos](../resources/irt/models.json)
- INSS TXT. Os exemplares de Setembro e Outubro de 2026 confirmam a estrutura dos registos e mostram diferenças no prefixo e no nome do ficheiro. A fórmula das posições 121–134 ainda requer um par folha/TXT da mesma competência com valores reconciliáveis ou a especificação do campo. [Perfil TXT e posições](payroll.md#folha-mensal-de-inss-em-txt)
- BAI XLS. O gerador BIFF8 usa por omissão uma cópia do modelo fornecido com os dados bancários do exemplar removidos. `PAYROLL_BAI_TEMPLATE_FILE` permite escolher outro modelo. [Modelo incluído](../resources/bai/PagamentosEmMassaTemplate.xls) · [Configuração do modelo](payroll.md#pagamentos-de-salários-no-modelo-bai)

Registe a revisão do modelo e a referência do exemplar usados para validar cada formato. Uma aceitação anterior aplica-se ao ficheiro submetido. Guarde a evidência dessa aceitação junto do ficheiro e da competência.

### Critérios para rever uma regra

1. Identifique o requisito `RN-…`, `CAL-…` ou `LIM-…`, a nova versão, a vigência, a fonte e o ponto de implementação efectivo.
2. Descreva as entradas e unidades, a fórmula, a precisão intermédia, a quantização final, os bloqueios e o tratamento de dados em falta.
3. Identifique as memórias de origem que ficam preservadas, incluindo a versão de cálculo e as referências do fecho. Indique se a mudança exige nova conferência, rectificação ou reconciliação de pagamentos, estornos, recibos e mapas já produzidos.
4. Publique a mudança numa versão própria e mantenha a versão que consta dos fechos anteriores. Documente a forma de distinguir resultados e ficheiros atribuídos a versões diferentes.

## 27 Exemplos integrados de cálculo

Os exemplos usam o perfil mensal de 2026, o regime geral e valores em kwanzas (Kz).

### Complemento salarial no mesmo mês

O primeiro processamento tem salário-base de 150.000,00 Kz. Após o fecho, é processado um complemento bruto de 150.000,00 Kz de remuneração integralmente sujeita a INSS e IRT, com salário-base de 0,00 Kz no segundo processamento. O exemplo assume ausência de subsídios, faltas e empréstimos.

| Grandeza | Primeiro processamento | Acumulado após complemento | Parcela do complemento |
| --- | ---: | ---: | ---: |
| Bruto | 150.000,00 | 300.000,00 | 150.000,00 |
| INSS do trabalhador | 4.500,00 | 9.000,00 | 4.500,00 |
| Matéria colectável de IRT | 145.500,00 | 291.000,00 | Usar 291.000,00 |
| IRT | 0,00 | 47.630,00 | 47.630,00 |
| Líquido | 145.500,00 | 243.370,00 | 97.870,00 |

O INSS do complemento é `9.000,00 − 4.500,00 = 4.500,00`. Sobre a matéria colectável acumulada, o IRT mensal é `31.250,00 + (291.000,00 − 200.000,00) × 18% = 47.630,00`. Como o primeiro processamento reteve 0,00 Kz de IRT, os 47.630,00 Kz são retidos no complemento. [Cálculo incremental do motor](../src/modules/payroll-engine/domain/services/payroll-calculation.service.ts) · [Escalões do perfil de 2026](../src/modules/payroll-engine/domain/rules/ao-2026.ts)

**Aceitação de CAL-SAL-007** — A soma dos líquidos dos dois processamentos é `145.500,00 + 97.870,00 = 243.370,00 Kz`. A retenção do complemento é apurada sobre o acumulado mensal.

### Faltas com subsídios por presença

A base mensal é de 228.800,00 Kz e o horário semanal é de 44 horas. A falta conferida é de 8 horas num dia normal de 8 horas. Alimentação de 22.000,00 Kz e transporte de 11.000,00 Kz dependem da presença. A ficha tem 22 dias úteis e o exemplo não inclui outros valores.

| Parcela | Antes da falta | Desconto | Valor efectivo |
| --- | ---: | ---: | ---: |
| Base | 228.800,00 | 9.600,00 | 219.200,00 |
| Alimentação | 22.000,00 | 1.000,00 | 21.000,00 |
| Transporte | 11.000,00 | 500,00 | 10.500,00 |
| **Total** | **261.800,00** | **11.100,00** | **250.700,00** |

O desconto da base é `228.800,00 × 12 × 8 ÷ (52 × 44) = 9.600,00`, com as duas durações na mesma unidade. A falta equivale a `8 ÷ 8 = 1` dia para efeitos de presença. Os 22 dias úteis aplicam-se apenas aos dois subsídios, com descontos de `22.000,00 ÷ 22 = 1.000,00` e `11.000,00 ÷ 22 = 500,00`. [Cálculo do desconto](../src/modules/payroll-engine/domain/calculators/absence-deduction.calculator.ts)

A incidência usa os valores efectivos. A base de INSS é **250.700,00 Kz**. Como cada subsídio efectivo fica dentro da respectiva isenção de IRT do perfil, o sujeito a IRT antes do INSS é **219.200,00 Kz** e a matéria colectável após 7.521,00 Kz de INSS do trabalhador é **211.679,00 Kz**. [Incidências do perfil de 2026](../src/modules/payroll-engine/domain/rules/ao-2026.ts)

### Liquidação de cessação com salário já processado

A base em vigor é de 300.000,00 Kz, o motivo objectivo está confirmado e a antiguidade indemnizatória é de seis anos. Foram confirmados 12 meses efectivos no ano. As gratificações de férias e de Natal são de 50% cada e estão por pagar. O exemplo considera zero para férias não gozadas, salários vencidos adicionais, aviso, outros créditos e outros descontos. Na mesma competência existe um salário fechado de 300.000,00 Kz, com 9.000,00 Kz de INSS do trabalhador e 47.630,00 Kz de IRT, em regime geral e com sujeição normal do Grupo A.

A compensação é `300.000,00 × (5 + 0,5) = 1.650.000,00`. Cada gratificação é `300.000,00 × 12 ÷ 12 × 50% = 150.000,00`. [Cálculo dos direitos brutos](../src/modules/cessation/domain/gross-cessation.ts)

| Parcela da cessação | Bruto | Base de INSS | Sujeito a IRT antes de INSS |
| --- | ---: | ---: | ---: |
| Compensação objectiva | 1.650.000,00 | 1.650.000,00 | 1.650.000,00 |
| Gratificação de férias | 150.000,00 | 0,00 | 150.000,00 |
| Natal | 150.000,00 | 150.000,00 | 150.000,00 |
| **Total novo** | **1.950.000,00** | **1.800.000,00** | **1.950.000,00** |

| Grandeza | Acumulado anterior | Acumulado após cessação | Parcela adicional |
| --- | ---: | ---: | ---: |
| Base de INSS | 300.000,00 | 2.100.000,00 | 1.800.000,00 |
| INSS do trabalhador | 9.000,00 | 63.000,00 | 54.000,00 |
| INSS da empresa | 24.000,00 | 168.000,00 | 144.000,00 |
| Sujeito a IRT antes de INSS | 300.000,00 | 2.250.000,00 | 1.950.000,00 |
| Matéria colectável de IRT | 291.000,00 | 2.187.000,00 | Usar 2.187.000,00 |
| IRT | 47.630,00 | 445.260,00 | 397.630,00 |

A matéria colectável acumulada é `2.250.000,00 − 63.000,00 = 2.187.000,00`. O IRT mensal é `402.250,00 + (2.187.000,00 − 2.000.000,00) × 23% = 445.260,00`. A cessação retém a diferença de `445.260,00 − 47.630,00 = 397.630,00`.

**Líquido da cessação** — `1.950.000,00 − 54.000,00 − 397.630,00 = 1.498.370,00 Kz`. Os 144.000,00 Kz de INSS adicional da empresa são um encargo patronal separado. O exemplo depende da confirmação dos pressupostos jurídicos, salariais e fiscais e da conciliação de direitos já pagos. O resultado fica como memória calculada de cessação. O lançamento fiscal e o pagamento têm fluxos próprios. [Liquidação fiscal da cessação](cessation.md#liquidação-fiscal-e-pdf) · [Cálculo das diferenças](../src/modules/cessation/domain/net-cessation.ts)
