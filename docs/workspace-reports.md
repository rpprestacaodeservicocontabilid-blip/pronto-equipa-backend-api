# Painel e relatórios internos

## Painel

`GET /api/v1/reports/dashboard` devolve `workforce`, `attendance` e `workspacePayroll`. O parâmetro opcional `month=AAAA-MM` selecciona a competência de assiduidade. Na sua ausência, usa o mês de `to`, de `from` ou da data de Luanda, nessa ordem.

- `workforce` reflecte o cadastro actual não arquivado. Conta departamentos distintos com equipa e apresenta trabalhadores sem departamento em `withoutDepartment`.
- `attendance` conta ocorrências de falta não canceladas que sobrepõem o mês e contabiliza os pedidos de férias por estado. `workersOnVacation` conta pessoas distintas com férias anuais aprovadas que sobrepõem esse mês. Os estados que preservam a aprovação e os segmentos de cada pedido também entram na verificação.
- `workspacePayroll` selecciona a competência mais recente com processamentos activos, dentro do filtro de período quando indicado. Mostra os fechos e os pendentes por estado. O bruto, o líquido da folha e o custo vêm dos resultados preservados dos fechos. `payable` vem dos saldos dos fechos, `paid` soma pagamentos com os estornos e `balance` é a diferença entre os dois. Sem fechos, o campo `closed` é nulo. Um fecho com memória ou liquidação incompleta gera erro em vez de produzir totais parciais.

A consulta salarial do painel exige `reports:payroll:read` e `reports:salary:read-sensitive`. A migração preenche as permissões em falta de administração e dá ao perfil RH o acesso operacional. As permissões são partilhadas com o catálogo existente e permanecem atribuídas ao reverter a migração.

## Relatórios salariais

| Pedido | Filtros |
| --- | --- |
| `GET /api/v1/reports/payroll/annual` | `year=AAAA`, `selection`, `format` |
| `GET /api/v1/reports/payroll/cost-centers` | `from=AAAA-MM-DD`, `to=AAAA-MM-DD`, `selection`, `format` |

`selection` aceita `CLOSED` (predefinição) ou `CALCULATED_APPROVED_CLOSED`. A segunda selecção inclui processamentos calculados à espera de aprovação, aprovados e fechados. As simulações e os processamentos inactivos ficam fora da selecção.

A visão anual agrupa os incrementos preservados por competência, mantém o IRT incremental com sinal e mostra também as rubricas originais no detalhe. O total anual de trabalhadores distintos é calculado sobre o ano inteiro. Os pagamentos são atribuídos à competência dos fechos de origem. Custos por centro usam a referência profissional da memória salarial e mantêm um grupo próprio para as entradas sem centro histórico. O custo é bruto mais encargos patronais da memória.

Sem `format`, a resposta é JSON. `format=PDF` e `format=XLSX` geram mapas internos com empresa, período, selecção, unidades e totais. A secção `Detalhe` do Excel contém as rubricas por trabalhador e processamento. Estes mapas servem a gestão interna.

## Relatórios do catálogo

O código `RPT-CTR-002` usa a data de referência em `from` ou a data de Luanda e um prazo `days` inteiro de 1 a 365, com predefinição de 30. O relatório selecciona contratos vigentes e inclui o termo igual à data de referência ou ao limite do prazo. Os estados apresentados no filtro devem pertencer ao relatório escolhido. `RPT-HR-002` agrega os efectivos actuais por departamento e `RPT-ATT-004` lista os registos de falta de um período.
