# Payroll — processamento salarial

O módulo segue o padrão existente de Express, TypeScript e Sequelize. `companyId` representa o tenant. Não foi adicionado outro ORM ao projecto. Fórmulas salariais, IRT e INSS pertencem ao `payroll-engine`; regras publicadas pertencem ao `legal-rules`.

## Estrutura

- `domain/`: estados, invariantes, valores monetários exactos, reconciliação e hashes canónicos.
- `application/ports/`: contratos de fontes, motor, regras legais e publicação.
- `application/use-cases/`: validação, filas persistentes, execução individual, reconciliação, aprovação, fecho, pagamentos, regularizações, relatórios e exportações.
- `infrastructure/`: modelos Sequelize, adaptadores de integração, exportadores PDF/XLSX e runtime BullMQ/outbox.
- `presentation/`: rotas, controller e schemas Zod.
- `payroll.module.ts`: composição, com injecção de serviço para testes ou integrações locais.

## Preparação

1. Configurar PostgreSQL e executar `npm run db:migrate` no ambiente pretendido. As migrations não são aplicadas pelo arranque da API. As duas migrations iniciais e as duas de conclusão de workflow são necessárias.
2. Atribuir as permissões `payroll:*` concretas aos papéis autorizados. Não há atribuição automática nem bypass global de administrador.
3. Configurar Redis e pelo menos uma instância da aplicação com `PAYROLL_WORKER_ENABLED=true`. Workers ficam desligados por omissão; comandos assíncronos permanecem na base até existir um worker.
4. Configurar `PAYROLL_ENGINE_URL`, `PAYROLL_LEGAL_RULES_URL`, `PAYROLL_EVENTS_URL` e `PAYROLL_INTEGRATION_TOKEN`. As URLs são configuração do operador, nunca valores enviados pelos clientes.
5. Publicar estruturas salariais e encerrar a assiduidade do período. Pedidos de descontos de empréstimos devem ser autorizados no módulo `loans` antes da captura das entradas.

O runtime é registado no bootstrap e encerrado antes de Redis e da base. A fila usa oito workers globais, limite de dispatch por empresa, lotes até 100 trabalhadores e `PAYROLL_TENANT_CONCURRENCY` entre 1 e 8, por omissão 2. A base é a fonte de verdade; leases e tokens protegem gravações de tarefas repetidas. O dispatcher procura tarefas persistentes a cada dez segundos. Falhas do motor são guardadas por trabalhador e recuperadas por `retry-failed`. Falhas transitórias de infraestrutura usam retry exponencial BullMQ. Permissões e vínculo activo do operador são verificados novamente nos workers.

## Contratos de integração

### Regras legais

`POST {PAYROLL_LEGAL_RULES_URL}/resolve` recebe `{ companyId, startDate, endDate }`. Resposta:

```json
{
  "version": "referencia-publicada",
  "status": "PUBLISHED",
  "effectiveFrom": "2026-01-01",
  "effectiveTo": null,
  "rules": {}
}
```

O serviço deve garantir regras publicadas para todo o intervalo, incluindo alterações de vigência dentro do período quando aplicável. Sem configuração ou sem regras válidas, a pré-validação produz uma pendência bloqueante.

### Motor salarial

`POST {PAYROLL_ENGINE_URL}/calculate` recebe `PayrollInputSnapshot` conforme o contrato TypeScript: identidade da empresa/execução/trabalhador, período de cálculo, IDs de snapshots, hash e dados completos. `data` contém segmentos contratuais/salariais históricos, assiduidade fechada filtrada por trabalhador, férias aprovadas, empréstimos, prestações, movimentos de pagamento e descontos autorizados. Contém ainda finalidade da execução, período de lançamento e, nas regularizações, resultado original e motivo.

A resposta deve cumprir `PayrollCalculationResult`: valores monetários em strings com duas casas decimais; moeda; versões do motor e regras; trace; rubricas EARNING, DEDUCTION e EMPLOYER_COST com origem. O módulo verifica identidade, versão legal, duplicados e reconciliação das rubricas com os totais. Encargos patronais não são subtraídos ao líquido.

Para rectificações e retroactivos, o motor devolve o resultado integral corrigido do período original; `payroll` preserva esse resultado e regista separadamente a diferença face ao original. O pagamento contém apenas a diferença. Diferenças negativas bloqueiam preparação automática e exigem tratamento autorizado de recuperação. Complementos devem respeitar o mesmo contrato de resultado integral de referência. Não enviar apenas o valor adicional como se fosse o resultado integral.

O cálculo mensal inclui as prestações planeadas com vencimento no mês e os descontos salariais avulsos já confirmados para esse mês que aguardam associação a um fecho. O resultado guarda as referências `loan-installment:UUID` e `loan-repayment:UUID` e os valores integrais. Se o montante exceder o saldo ou o limite mensal de descontos, o cálculo exige correcção.

No fecho, a folha verifica novamente as prestações, o saldo e os movimentos avulsos. Na mesma transacção, confirma as prestações e associa os movimentos avulsos ao processamento. Cada avulso reduz a dívida quando é registado. A associação ao fecho apenas identifica em que folha foi incluído. O cálculo, a simulação e a aprovação deixam o saldo em dívida intacto.

## Anos e preparação mensal

- `GET /years` lista os anos da empresa. `POST /years` recebe `{ "year": 2026 }`, aceita de 2000 a 2100 e devolve o registo existente em caso de repetição. O primeiro processamento de um ano cria a ligação automaticamente. A vigência das regras do motor vem das versões publicadas.
- `POST /periods/:id/preparation` usa um período aberto que abrange o mês civil. Envie `{}` para preparação colectiva ou `{ "employeeId": "UUID" }` para um trabalhador. A resposta apresenta a sequência do processamento e as pendências de cada trabalhador.
- `POST /runs/:id/preparation` com `expectedVersion` actualiza a memória e as rubricas em rascunho ou calculado, invalida as confirmações anteriores e devolve o processamento a rascunho. Um aprovador pode usar `POST /runs/:id/return-to-draft` com `expectedVersion` e `reason` para devolver um processamento aprovado antes de alterar a selecção.
- O primeiro fecho usa a base vigente no primeiro dia. Os complementos do mês começam com base zero e apuram a diferença de INSS e IRT com a memória dos fechos anteriores. Mudanças de regime e alterações às faltas conferidas exigem reconciliação.

## Cálculo salarial de 2026

O processamento mensal usa o perfil `ao-2026-trunc-rubrics-v7`. Obtenha o corpo de `rules` em `GET /engine/profile` e registe-o na gestão de regras legais com as referências e a vigência confirmadas. A versão tem de ser submetida, aprovada por outro operador e publicada antes de calcular a folha. Por omissão, a folha consulta o catálogo local. `PAYROLL_LEGAL_RULES_URL` permite usar outro serviço de regras publicadas.

Para rever o âmbito mensal, a precisão e a origem dos valores apresentados nos diferentes documentos, consulte a [matriz de restrições e rastreabilidade](governance.md#26-restrições-e-rastreabilidade).

Os [exemplos integrados de cálculo](governance.md#27-exemplos-integrados-de-cálculo) mostram a reconciliação de um complemento e o efeito de uma falta nas bases de INSS e IRT.

O campo `terms.payrollRegime` do contrato aceita `GENERAL`, `RETIRED` ou `SPECIAL`. O valor ausente representa o regime geral. Regimes especiais exigem tratamento próprio.

- `PUT /runs/:id/preparation/:employeeId/rubrics` recebe `expectedVersion` e `rubrics`. Cada linha contém `id` (UUID), `code`, `amount` e `evidence` quando exigida. Use `OVERTIME` para o montante de horas extras já apurado, com memória de pelo menos 10 caracteres. Use o lançamento próprio para o Natal e o módulo de cessação para rescisões.
- `POST /engine/daytime-overtime` recebe `baseSalary`, `weeklyHours` e `monthlyMinutes`. O cálculo é auxiliar para trabalho extraordinário diurno normal e devolve um montante que pode ser lançado depois de conferido.
- `POST /engine/simulate` recebe `month`, `baseSalary`, `regime` e `rubrics`. A simulação usa o mesmo motor de 2026 com o limite de descontos calculado sobre o pagamento simulado e devolve `simulation: true`.

## Aprovação, fecho e anulação

- `POST /runs/:id/approve` aceita a versão actual de um processamento integralmente calculado. A aprovação e o fecho exigem um administrador da empresa. As políticas de aprovação existentes podem exigir mais de um aprovador.
- `POST /runs/:id/close` valida a vigência das regras, o NIF da empresa, o NIF e o INSS dos trabalhadores e a correspondência das memórias e descontos. O fecho confirma os movimentos de empréstimos na mesma transacção. O pagamento é registado separadamente.
- Os erros de cálculo ficam disponíveis por trabalhador em `GET /runs/:id/issues`. Os resultados já calculados ficam disponíveis para conferência e o resumo apresenta `totals: null` enquanto houver bloqueios.
- `POST /runs/:id/return-to-draft` exige `expectedVersion` e motivo de pelo menos 3 caracteres para um processamento calculado ou aprovado. `POST /runs/:id/annul` exige administrador, `expectedVersion` e motivo para um fecho existente.
- A anulação exige anular os complementos posteriores e reconciliar pagamentos em curso ou liquidados. O processamento passa a `ANNULLED`, conserva o fecho e os pagamentos originais e grava as contrapartidas dos empréstimos. A evidência fica em `GET /runs/:id/annulment`.

## Pagamentos efectuados

As rotas sob `/api/v1/payments/recorded` registam pagamentos já efectuados. A consulta usa o líquido do recibo definitivo quando disponível e calcula o pago pela soma dos movimentos, incluindo estornos. Um saldo negativo sinaliza pagamento em excesso.

- `GET /results/:id` mostra o líquido, o pago, o saldo e os movimentos registados de um resultado salarial. `POST /results/:id` regista `amount`, `paymentDate`, `method`, `reference` e `idempotencyKey`. Os métodos são `BANK_TRANSFER`, `CASH` e `CHEQUE`.
- `POST /movements/:id/reverse` recebe `reason` e `idempotencyKey` e cria uma contrapartida negativa ligada ao original. O histórico original fica disponível.
- `GET /periods/:id` devolve os saldos das entradas do período. Envie todos os pares `resultId` e `balance`, incluindo saldos a zero, em `expectedBalances` quando chamar `POST /periods/:id/confirm`. O pedido inclui a data, a referência e a chave de idempotência. O método é opcional e, se omitido, fica por especificar.

## Recibos e exportação da folha

- O recibo definitivo valida a memória do fecho e a identificação fiscal actual. Se o pago, o saldo ou outro dado de consulta mudar, o descarregamento apresenta uma cópia actualizada. O PDF original e a sua assinatura SHA-256 ficam preservados.
- Num fecho de versão legada reconhecida, o recibo discrimina o desconto avulso confirmado que pertence ao primeiro fecho elegível do trabalhador no mês. Mostra o líquido original e o ajustado, com pago e saldo em separado.
- `POST /exports` aceita `fitToOnePage: true` para PDF. A folha mostra as rubricas presentes e os totais de bruto, descontos, líquido, pago e saldo. O ajuste de página aplica-se à folha salarial.

Os módulos `payroll-engine` e `legal-rules` estão implementados neste repositório. O `payroll` usa o motor local e o resolvedor HTTP das regras legais; as taxas continuam a depender de regras oficiais publicadas e revistas. Consulte `src/modules/payroll-engine/README.md` e `docs/legal-rules.md` para configurar as integrações.

### Faltas e perda de remuneração

O prefixo `/api/v1/attendance/absences` usa o mesmo contexto de empresa. A migração `20261130000007` atribui as permissões de faltas aos perfis de RH e administrador de empresa.

| Operação | Método e caminho |
| --- | --- |
| Registar e listar | `POST /` e `GET /` |
| Editar e consultar histórico | `PUT /:id` e `GET /:id` |
| Aprovar, recusar ou cancelar | `POST /:id/decisions` |
| Definir o efeito salarial | `PATCH /:id/effect` |
| Conferir a versão aprovada | `POST /:id/conferences` |
| Consultar alertas | `GET /alerts/:employeeId` |

Os comandos sobre um registo existente usam `expectedVersion`. A conferência salarial guarda um fundamento de pelo menos dez caracteres. Para `LOSS`, confirme os minutos contratuais em `weeklyMinutes` e `dailyMinutes` e as políticas independentes em `mealPolicy` e `transportPolicy` (`FIXED`, `ATTENDANCE` ou `UNCONFIRMED`). Para rubricas por presença, informe os dias úteis da ficha em `workingDays`. Use `mealComponentCode` e `transportComponentCode` quando a empresa usa códigos diferentes dos reconhecidos pelo motor, como `MEAL` e `TRANSPORT`. Para `NO_LOSS`, a aprovação continua a exigir conferência e fundamento.

O cálculo com perda exige um mês completo de 2026 e conferências compatíveis. O snapshot guarda a assinatura e a evidência de cada conferência. O motor soma os minutos, aplica a fórmula horária à base mensal e calcula os cortes por presença antes de INSS e IRT. Um complemento do mesmo mês usa o corte base congelado para calcular a diferença face ao original. Alterações da assinatura ou cortes por presença no complemento exigem reconciliação. [Lei Geral do Trabalho, arts. 237.º/7 e 240.º/2](https://www.maptss.gov.ao/wp-content/uploads/2024/06/Lei-Geral-do-Trabalho-2023.pdf)

### Subsídios recorrentes e Natal

O cadastro por trabalhador está em `/api/v1/salary-structure/employees/:employeeId/allowances`. Envie `POST` com `items` contendo `code`, `amount` em string decimal e, opcionalmente, `active`. Use `PUT /:id` com o montante, o estado activo e a versão esperada para actualizar uma rubrica existente. A mesma rubrica só pode constar uma vez na ficha.

1. Em `/api/v1/payroll/runs/:id/preparation`, use `POST` com `expectedVersion` para carregar a base histórica e os subsídios activos. Use `GET` para consultar o que ficou preparado e o `fingerprint` de cada trabalhador. A sugestão de Natal projecta os meses completos até 31 de Dezembro, limitada pela saída conhecida.
2. Envie `POST /runs/:id/christmas` com a versão, o trabalhador, o `fingerprint`, os `confirmedMonths`, `confirmEffectiveService: true` e a percentagem de 50 ou 100. Para 100%, inclua `foundation` com pelo menos dez caracteres.
3. Para todo o processamento de 2026, use `POST /runs/:id/christmas/batch` com a versão e percentagem para o lote, `foundation` quando aplicável e um `items` com todos os trabalhadores e as respectivas confirmações. O fundamento do lote tem até 200 caracteres.

O lançamento fica em rascunho e requer nova validação, cálculo e conferência. A rubrica Natal é calculada como base histórica × meses completos ÷ 12 × percentagem ÷ 100. As versões já calculadas conservam a memória salarial. A migração `20261130000008` acrescenta o cadastro e as versões de preparação.

### Eventos

`PAYROLL_EVENTS_URL` recebe os eventos da outbox por POST com Bearer token e `Idempotency-Key` igual ao ID do evento. O endpoint deve responder 2xx somente depois de aceitar duravelmente o evento. Consumo é pelo menos uma vez e precisa deduplicar por empresa e ID. O fecho inclui referências e evidências dos resultados; preparação de pagamentos inclui as instruções. `payments`, `payslips`, `reports` e notificações são consumidores independentes. Fecho não significa salário pago.

A publicação usa transacção, locks e marca `publishedAt` apenas após sucesso. Sem endpoint configurado os eventos permanecem pendentes; não são descartados. Como o payload de fecho contém dados salariais, o endpoint deve pertencer a um consumidor interno autorizado.

## API

Prefixo `/api/v1/payroll`. Todas as rotas requerem JWT, contexto `X-Company-Id` e permissões do tenant.

| Operação | Endpoint | Permissão |
| --- | --- | --- |
| Listar/consultar períodos e execuções | GET /periods, /periods/:id, /runs, /runs/:id | payroll:read |
| Criar período | POST /periods | payroll:periods:create |
| Alterar rascunho | PATCH /periods/:id | payroll:periods:update |
| Abrir/encerrar período | POST /periods/:id/open, /close | payroll:periods:open, payroll:periods:close |
| Criar execução | POST /runs | payroll:runs:create |
| Enfileirar validação | POST /runs/:id/validate | payroll:runs:validate |
| Enfileirar cálculos | POST /runs/:id/process | payroll:runs:process |
| Repetir falhados | POST /runs/:id/retry-failed | payroll:runs:retry |
| Cancelar provisório | POST /runs/:id/cancel | payroll:runs:cancel |
| Progresso/pendências/totais | GET /runs/:id/progress, /issues, /summary | payroll:read |
| Resultados e detalhes | GET /runs/:id/results, /results/:resultId | payroll:results:read-sensitive |
| Explicação | GET /runs/:id/results/:resultId/explanation | payroll:results:read-sensitive |
| Submeter/aprovar/rejeitar | POST /runs/:id/submit, /approve, /reject | payroll:approvals:submit, :approve, :reject |
| Fechar | POST /runs/:id/close | payroll:closing:execute |
| Consultar fecho | GET /runs/:id/closing | payroll:results:read-sensitive |
| Histórico | GET /runs/:id/history | payroll:history:read |
| Preparar/consultar instruções | POST/GET /runs/:id/payment-instructions | payroll:payments:prepare, :read |
| Rectificar/complementar | POST /runs/:id/corrections, /supplements | payroll:corrections:create |
| Comparação | GET /runs/:id/comparison?otherRunId=UUID | payroll:results:compare e read-sensitive |
| Relatórios | GET /reports/summary, /deductions, /employer-costs?periodId=UUID | payroll:reports:read; mapas individuais também read-sensitive |
| Políticas | GET/POST /policies | payroll:policies:manage |
| Solicitar exportação | POST /exports | payroll:export e read-sensitive |
| Descarregar exportação pronta | GET /exports/:id/download | payroll:export e read-sensitive |

Período: `{ "startDate": "2026-11-01", "endDate": "2026-11-30", "paymentDate": "2026-11-30" }`. Comandos de transição: `{ "expectedVersion": 1 }`; rejeição também exige `reason`. PATCH exige datas completas e `expectedVersion`.

Execução: `{ "periodId": "UUID", "runType": "REGULAR", "executionScope": "INDIVIDUAL", "employeeIds": ["UUID"], "idempotencyKey": "novembro-001" }`. Finalidades: REGULAR, OFF_CYCLE, SUPPLEMENTARY, RETROACTIVE, CORRECTION, TERMINATION, SIMULATION. `executionScope` distingue INDIVIDUAL de COLLECTIVE. Não existe runType INDIVIDUAL.

Regularizações exigem `originalRunId` fechado, `reason` e trabalhadores do resultado original. As rotas aninhadas preenchem o ID original e a finalidade. Para regularizar novamente o mesmo trabalhador, usar a rectificação fechada mais recente como original; a aplicação impede diferenças repetidas contra o mesmo resultado.

Exportação: `{ "runId": "UUID", "format": "PDF", "idempotencyKey": "exportacao-001" }`, ou formato XLSX. Resposta 202 com ID; o download devolve conflito enquanto pendente. Exportações expiram em 24 horas. XLSX usa células de texto para impedir execução de fórmulas. PDF é tabular, com páginas e sem layout de recibo de vencimento. A emissão oficial do recibo pertence ao módulo payslips.

## Mapa mensal de IRT A2.1

`POST /api/v1/payroll/irt/exports` recebe `{"month":"2026-11","model":"DETAILED"}` ou `{"month":"2026-11","model":"SIMPLIFIED"}`. A resposta é o Excel e exige as permissões `payroll:export` e `payroll:results:read-sensitive`. A transferência do ficheiro não comprova entrega à AGT.

O mês reúne os processamentos definitivos calculados, em aprovação, aprovados e fechados. Um rascunho ou cálculo incompleto activo impede a exportação. Simulações e processamentos anulados, cancelados ou rejeitados ficam fora do mapa. A aplicação reconcilia as rubricas e os incrementos com a memória acumulada por trabalhador. Configure a localização de trabalho do trabalhador em `terms.workLocation` do contrato, com `province` e `municipality`, quando difere da localização da empresa. A aplicação usa a província e o município da empresa como valor padrão. Com `"mapIngombota":true`, Ingombota ou Ingombotas em Luanda usa a opção LUANDA do modelo, se constar das suas listas.

Os dois modelos recebidos estão incluídos em `resources/irt` e na imagem da API. Cada modelo usa o seu intervalo nomeado `Provincia` e os intervalos de municípios por código. No detalhado, a coluna D recebe o código da província, a N reúne os excessos de alimentação e transporte e a X reúne comissão e outros subsídios sujeitos. A cópia integrada do detalhado mantém as folhas do original e resolve a referência de isenção para a folha local `Auxiliar`.

Para substituir um modelo, instale o Excel vazio num directório reservado à configuração da aplicação e aponte `PAYROLL_IRT_TEMPLATE_MANIFEST` para o manifesto JSON no mesmo directório. No Docker, o volume da API em `/app/storage` pode guardar os ficheiros em `/app/storage/irt`. Em produção, mantenha a escrita nessa pasta reservada aos operadores. A API devolve 503 se o modelo solicitado estiver indisponível ou a configuração for incompatível.

O manifesto aceita as chaves `DETAILED` e `SIMPLIFIED`, conforme os modelos que precisam de configuração. Cada uma contém:

- `file`, nome do ficheiro `.xlsx` no mesmo directório.
- `sheet`, nome exacto da folha de preenchimento.
- `columns`, mapa das letras das colunas para os campos da aplicação. Use um campo por coluna ou um conjunto de campos monetários quando o modelo pede a soma num único campo. Cada campo deve aparecer uma só vez. Deixe de fora os campos do Excel sem informação suportada. A1, A2 e a primeira linha de dados são fixas em ambos os modelos.
- `locations`, lista de intervalos do catálogo territorial no próprio Excel. Cada intervalo contém `sheet`, `firstRow`, `lastRow`, `province` e `municipality`. As duas últimas são as colunas com os nomes. Se o modelo pede um código em vez do nome, indique também as colunas `provinceValue` ou `municipalityValue` com os valores oficiais do mesmo intervalo. Se o Excel usa intervalos nomeados por código, indique um objecto com `provinceRange` e `provinceDescription`, seguindo o manifesto detalhado incluído.

Os dois modelos ligam `name`, `nif`, `inss`, `province`, `municipality`, `gross`, `inssBase`, `inssEmployee`, `irtBase` e `irt`. O simplificado usa F para `effectiveBase`, G para `exemptBenefits`, H para `otherTaxable` e I para `gross`. O detalhado também liga `originalBase`, `baseCut`, `mealExcess`, `transportExcess`, `MEAL`, `TRANSPORT`, `VACATION`, `CHRISTMAS`, `BONUS`, `COMMISSION`, `CASH_SHORTAGE`, `HOUSING`, `ATTIRE`, `REPRESENTATION`, `OTHER_SUBJECT` e `OVERTIME`.

O detalhado aceita ainda `manualExcess` e `manualInss` para os indicadores do modelo. O excesso usa o total consolidado pela aplicação. O registo manual de INSS é assinalado quando o motor aplica a taxa do regime de reformado.

No simplificado, a base e a contribuição de INSS vão em J e L, a matéria colectável em M e o IRT em O. Os indicadores opcionais `inssExempt` (K) e `irtExempt` (N) recebem `N` para o regime geral suportado. Um apuramento de IRT de zero mantém o trabalhador na exportação. As linhas 3 e 4 do modelo são preservadas e os trabalhadores começam na linha 5.

Processamentos anteriores à captura da identificação fiscal podem usar os dados da empresa e da ficha fiscal quando a última alteração de ambos é anterior à gravação da memória. A exportação bloqueia quando não encontra essa evidência.

## Folha mensal de INSS em TXT

`POST /api/v1/payroll/inss/exports` recebe `{"month":"2026-10"}` e devolve o TXT de regime geral. Exige `payroll:export` e `payroll:results:read-sensitive`. A inscrição da empresa vem de `profile.inssRegistration` e os dados do segurado vêm da memória salarial, com a conciliação cumulativa partilhada com o IRT. Cada descarga autorizada grava o evento `payroll.inss.exported`.

O nome concatena a inscrição sem os zeros iniciais, o ano, o mês e o indicador `0` da folha normal. Para `004657912` em outubro de 2026, resulta `46579122026100.txt`. O cabeçalho conserva a inscrição com nove dígitos e começa sempre por `0027`. Os registos têm 180 bytes ASCII e são separados por CRLF.

Os TXT de referência de Setembro e Outubro de 2026 confirmam o formato ASCII de 180 bytes por registo, os separadores CRLF, a inscrição de nove dígitos no cabeçalho e o rodapé. Os exemplares diferem nos seguintes pontos.

| Referência | Prefixo do cabeçalho | Inscrição no nome do ficheiro |
| --- | --- | --- |
| Setembro de 2026 | `0027` | Mantém os zeros à esquerda |
| Outubro de 2026 | `0401` | Remove os zeros à esquerda |
| Perfil do exportador | `0027` fixo | Remove os zeros à esquerda |

O exportador reproduziu os registos dos segurados com inscrição válida nos dois exemplares. No TXT de Setembro, 25 dos 32 registos apresentam apenas zeros e espaços no campo de inscrição. O perfil actual rejeita esses registos.

A folha de remunerações identifica a coluna D como «Salário Base» e a E como «Remunerações Adicionais». O exportador escreve a base salarial efectiva nas posições 107–120 e calcula o valor das posições 121–134 pela diferença entre a base contributiva mensal conciliada e a base salarial efectiva. A folha recebida e o TXT de Setembro têm contribuintes distintos. A folha e o TXT de Outubro têm inscrições de segurados em comum, com montantes diferentes. Para confirmar a fórmula das remunerações adicionais, é necessário um par folha/TXT reconciliável da mesma competência ou uma especificação do campo.

O catálogo fornecido associa `0401` a Luanda e não contém `0027`. A função de consulta de município recebe o catálogo como argumento e devolve `0000` quando não obtém um código único. O exportador aplica o perfil fixo indicado acima. Os exemplares e a folha servem como referência de validação. A API gera o TXT directamente a partir dos resultados salariais consolidados.

## Pagamentos de salários no modelo BAI

`POST /api/v1/payroll/bai/exports` recebe `periodId`, `paymentDate` em AAAA-MM-DD e `reference`. Envie `runIds` para limitar a selecção a processamentos específicos. A API exige `payroll:export` e `payroll:results:read-sensitive`. A descarga regista `payroll.bai.exported` sem guardar IBANs no evento.

O montante de cada beneficiário é a soma dos saldos positivos depois de pagamentos e estornos. Um excesso pago numa entrada bloqueia a exportação. O saldo fica pendente de exportação enquanto existir um pagamento bancário em curso para a mesma entrada. O XLS prepara a transferência para conferência. A submissão ao banco e o registo do pagamento são etapas próprias.

O Docker inclui o gerador Java e uma cópia do modelo BIFF8 fornecido, com os dados bancários do exemplar removidos. O modelo integrado é usado por omissão. Para o substituir, configure `PAYROLL_BAI_TEMPLATE_FILE` com o caminho de um XLS BIFF8 sem dados bancários preenchidos. No Docker, pode usar `/app/storage/bai/modelo-bai.xls` como caminho alternativo. Fora do Docker, compile o gerador com `mvn -f resources/bai/renderer/pom.xml verify` e JDK 17. Use `PAYROLL_BAI_RENDERER_FILE` se o JAR estiver num caminho diferente do predefinido.

A folha `Início` recebe o código `08`, o NIB BAI, a data e a referência em B4:E4. A folha `Movimentos` conserva os estilos e larguras das cinco colunas da tabela e começa em A1. O montante é texto com duas casas e separador decimal por ponto no modelo incluído. O gerador usa a vírgula nos modelos alternativos sem um exemplo com ponto na linha de dados logo após o cabeçalho. A folha `Motivos` permanece no XLS.

## Declaração de vínculo laboral

`POST /api/v1/payroll/employment-declarations` descarrega a declaração no formato pedido. A operação exige `payroll:export` e `payroll:results:read-sensitive`.

```json
{
  "employeeId": "UUID",
  "referenceMonth": "2026-11",
  "issueDate": "2026-12-01",
  "location": "Luanda",
  "purpose": "instrução do processo de crédito",
  "signatoryName": "Nome do responsável",
  "signatoryRole": "Directora de Recursos Humanos",
  "format": "DOCX"
}
```

Use `PDF` para o documento em PDF. Quando omitida, a data de emissão é a data civil de Luanda. O trabalhador deve estar activo na empresa e manter o vínculo na data declarada. O sistema lê o NIF da ficha fiscal e prefere a função organizacional ligada à ficha, com a função textual legada como alternativa quando não há ligação.

A remuneração líquida usa os valores originais conciliados dos fechos do mês, incluindo complementos. Pagamentos e ajustes de empréstimos posteriores ao fecho ficam fora do valor declarado. A operação grava um evento de auditoria de geração. A assinatura formal, quando exigida, é tratada depois da emissão.

## Garantias de persistência

PostgreSQL recebe RLS forçado, referências compostas por empresa, índices, unicidade por resultado/trabalhador, snapshots de entrada imutáveis, evidências imutáveis e triggers de protecção dos resultados fechados. Comandos financeiros usam transacções e bloqueio por empresa; versões esperadas rejeitam comandos desactualizados. O utilizador que cria ou submete não pode aprovar a execução. A política permite de um a cinco aprovadores distintos e fica capturada na submissão.

A mesma chave de criação com os mesmos dados devolve a execução original; parâmetros diferentes produzem conflito. Processamentos regulares não repetem o trabalhador no período. Fecho e instruções de pagamento não duplicam resultados em reexecução. Não há endpoint para injectar resultados arbitrários nem alterar directamente uma folha fechada.

## Verificação e entrada em produção

Os testes usam motor e fontes determinísticas de fixture, não regras fiscais reais. A suite completa do projecto passou com 277 testes antes dos últimos reforços do workflow; testes específicos cobrem cálculo, hashes, isolamento, permissões HTTP, falhas, retries, políticas, regularizações, fecho e exportações.

Docker local indisponível durante esta implementação: RLS, triggers PostgreSQL, BullMQ/Redis real e carga de 500–5.000 utilizadores não foram executados neste ambiente. Antes da entrada em produção é necessário validar as migrations PostgreSQL com um papel de aplicação sem BYPASSRLS, executar testes de concorrência/recuperação com Redis e o motor real, verificar consumidores de pagamentos/recibos/empréstimos e validar juridicamente as regras publicadas. Os adaptadores preparados não significam que esses serviços externos já estejam implementados ou configurados.
