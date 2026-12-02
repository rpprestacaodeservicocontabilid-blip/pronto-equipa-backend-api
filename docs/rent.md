# RENT anual

A API de preparação em `/api/v1/rent` requer a permissão `rent:manage`, atribuída aos perfis de administração e RH. O ano aceite vai de 2000 a 2100. A janela começa em 1 de Abril do ano anterior e termina em 31 de Março do ano pedido. Use `REGULAR_ANNUAL` para configurar esta preparação. Início de actividade e regime sazonal seguem fluxos próprios. [Guia do INEFOP](https://inefop.gov.ao/quick-guides/Submit_RENT.pdf#page=11)

| Operação | Pedido | Corpo |
| --- | --- | --- |
| Consultar preparação e pendências | `GET /:year` | |
| Guardar configuração | `PUT /:year` | `expectedRevision`, `configuration` |
| Guardar dados de um trabalhador | `PUT /:year/workers/:employeeId` | `expectedRevision`, `worker` |
| Confirmar revisão | `PUT /:year/review` | `expectedRevision`, `fingerprint`, `confirmations` |
| Declarar entrega | `PUT /:year/delivery` | `expectedRevision`, `delivery` |
| Exportar mapa de apoio | `GET /:year/exports/pdf` ou `/xlsx` | |
| Exportar pacote de preparação | `GET /:year/exports/json` | |

A consulta combina o cadastro da empresa com as entradas específicas do RENT. Na primeira preparação, a revisão é 0. Cada pedido de gravação incrementa a revisão e rejeita pedidos baseados numa revisão anterior.

- `configuration` contém `regime`, `company`, `centers` e `attachments`. Preencha os códigos confirmados de província, município e centro de emprego em `company`, e os contactos e morada em falta. Cada centro usa um UUID em `id` e pode referenciar um estabelecimento da empresa em `organizationId`. Envie nome, morada, códigos de província, município e actividade, telefone, e-mail, instrumento e caixa postal quando aplicável. A contagem vem das atribuições do próprio mapa.
- `worker` contém os campos de preparação de um trabalhador e substitui o conjunto anteriormente guardado para ele. O cadastro fornece os dados disponíveis, incluindo um documento quando só há um registado. Preencha separadamente os códigos INEFOP, o centro físico e a identificação quando faltarem. Forneça `angolanNationality` e os códigos de província e município para nacionalidade angolana. Para passaporte, indique `document.visaNumber` e a cópia do visto.
- Use texto decimal para os montantes e `AAAA-MM-DD` para datas. A consulta mostra a referência salarial e o identificador da fonte histórica. Pode indicar `contractSalary` com `contractSalaryEvidence` quando precisar de fundamentar um montante diferente ou preencher uma falta de histórico. Informe `totalRemuneration` e marque `totalConfirmed` após a conferência.
- `configuration.attachments` contém IDs de documentos privados da empresa. `worker.attachments` contém objectos `{ "documentId": "...", "kind": "IDENTITY" }`, com tipos `IDENTITY`, `WORK_VISA` e `OTHER`. A preparação guarda referências a versões disponíveis dos anexos do titular.

Para rever, envie o `fingerprint` da consulta e `confirmations` com `companyInInefop`, `centers`, `workers` e `attachments` a `true`. Uma mudança no conteúdo a rever invalida a confirmação anterior. Confirme os códigos nas listas do INEFOP. A aplicação mantém os códigos como texto e os nomes do cadastro como referência. [Campos do guia técnico do INEFOP](https://inefop.gov.ao/quick-guides/Submit_Map_Rent_API.pdf#page=10)

O PDF e o Excel estão disponíveis durante a preparação. O pacote JSON usa o formato interno `PRONTOEQUIPAS_RENT_PREPARATION` e exige uma revisão actual, período concluído e ausência de pendências. Para declarar entrega, envie juntos `delivery.date` e `delivery.reference`, entre o fim do período e a data actual, sobre a versão revista. A declaração fixa os dados revistos para consulta e o estado `DELIVERY_DECLARED` representa o registo feito pelo utilizador. O pacote e os mapas servem de apoio à entrega no INEFOP.

## Guia e ficheiros de apoio

O Guia RENT mostra o formulário do portal em quatro etapas. Confirme a empresa e o centro de emprego, os centros físicos de trabalho, os trabalhadores e os documentos, e reveja o mapa antes da submissão. Para o regime anual regular, a competência 2026 abrange 1 de Abril de 2025 a 31 de Março de 2026. Os ficheiros de apoio da API são gerados a partir da preparação guardada. [Guia de utilização do INEFOP](https://inefop.gov.ao/quick-guides/Submit_RENT.pdf)

| Ficheiro gerado | Uso |
| --- | --- |
| `rent-AAAA.xlsx` | Conferir e transcrever os dados das folhas Empresa, Centros, Trabalhadores e Anexos e resolver os itens da folha Pendências. |
| `rent-AAAA.pdf` | Consultar o período, os centros, os trabalhadores, as remunerações e as pendências num mapa interno. |
| `rent-AAAA.json` | Consultar a versão revista do pacote interno, com os dados da preparação e as referências aos anexos privados. |

No portal, o operador selecciona primeira submissão ou actualização, conclui a submissão e acompanha o pagamento e a análise pelo INEFOP. O certificado é disponibilizado no portal após a aprovação. No sistema, `DELIVERY_DECLARED` regista a data e a referência informadas pelo utilizador. [Submissão, acompanhamento e certificado](https://inefop.gov.ao/quick-guides/Submit_RENT.pdf#page=13)
