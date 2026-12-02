# Processos disciplinares

A API está em `/api/v1/disciplinary`. A consulta requer `disciplinary:read`. Preparação, entrega, entrevista, comunicação, arquivo e captura de documentos requerem `disciplinary:manage`. O registo de decisão exige `disciplinary:decide` e pertença activa à administração da empresa.

| Operação | Pedido | Campos |
| --- | --- | --- |
| Listar | GET / | `page`, `limit`, `employeeId` opcionais |
| Consultar | GET /:id | Inclui os dados do processo e os documentos guardados |
| Abrir | POST / | `employeeId`, `openedOn` opcional e campos da preparação |
| Substituir preparação | PUT /:id | Campos da preparação e `expectedVersion` |
| Registar convocatória entregue | POST /:id/deliver | Dados da convocatória efectiva, `vacationConfirmed: true` e `expectedVersion` |
| Registar ocorrência | POST /:id/interview-notes | `occurredOn`, `outcome` com `ABSENT` ou `ADJOURNED`, `notes` e `expectedVersion` |
| Registar entrevista realizada | POST /:id/interview | `heldOn`, `defense`, `evidence`, `participants`, `minutesWritten: true`, `minutesSigned: true` e `expectedVersion` |
| Registar decisão | POST /:id/decision | `decidedOn`, `provenFacts`, `reasoning`, `outcome`, `responsible` e `expectedVersion` |
| Concluir comunicação | POST /:id/communication | `communicatedOn`, `method`, `evidence`, `unionReview` e `expectedVersion` |
| Arquivar sem decisão | POST /:id/archive | `reason` com pelo menos 10 caracteres e `expectedVersion` |
| Capturar documento | POST /:id/documents | `kind` e `expectedVersion`. Devolve o identificador do documento |
| Descarregar documento | GET /:id/documents/:documentId | `format=DOCX` ou `format=PDF` |

Na preparação, envie `factsOn`, `knownOn`, `facts`, `qualification`, `holidays`, `calendarConfirmed: true` e `vacationConfirmed: true`. As datas usam AAAA-MM-DD. A omissão de `openedOn` utiliza a data de Luanda. Os feriados são guardados com a versão preparada. A abertura e a entrega consultam as férias anuais aprovadas do trabalhador.

O objecto opcional `summons` da preparação contém `deliveryOn`, `interviewOn`, `interviewTime` no formato HH:MM, `location` e `method`. Os métodos aceites são `RECEIPT`, `WITNESSES`, `REGISTERED_MAIL` e `CORPORATE_EMAIL`. Na comunicação, `unionReview` requer `{ "status": "NOT_APPLICABLE", "reason": "..." }` ou `{ "status": "SENT", "sentOn": "AAAA-MM-DD", "evidence": "..." }`.

Os prazos são calculados a partir do calendário confirmado e as datas de abertura e entrega têm de respeitar os dois limites. Uma ocorrência de ausência ou adiamento mantém o processo à espera de entrevista. As decisões seguem o fluxo de revisão humana. Os casos históricos ou excepcionais fora deste fluxo exigem tratamento separado.

O aviso (`NOTICE`) é capturado na preparação. A convocatória (`SUMMONS`) pode ser capturada a partir da preparação com agendamento ou após registar a entrega. A ata (`MINUTES`) fica disponível após a realização da entrevista e a decisão (`DECISION`) após o seu registo. Cada tipo e versão devolvem uma fotografia imutável que pode ser descarregada após o encerramento ou arquivo. A assinatura e a entrega são realizadas por pessoas autorizadas. O módulo regista a tramitação e mantém o cadastro laboral e financeiro fora dessa operação.

## Modelos Word e PDF

Os quatro modelos fornecidos foram adaptados ao [gerador disciplinar](../src/modules/disciplinary/domain/disciplinary-documents.ts). Word e PDF usam a mesma fotografia dos dados. A identificação inclui NIF, morada, número mecanográfico e função quando disponíveis no cadastro no momento da captura.

| Modelo | Conteúdo |
| --- | --- |
| Aviso prévio | Factos indicados, enquadramento e espaço para tomada de conhecimento |
| Nota de culpa e convocatória | Factos imputados, enquadramento, data, hora e local da entrevista e direito de defesa. A data de entrega distingue previsão de registo efectivo. |
| Ata da entrevista | Data efectiva, participantes, defesa e provas registadas. Inclui espaços de assinatura para as partes e acompanhantes quando aplicável. |
| Comunicação de decisão | Factos provados, defesa, provas, fundamentação, decisão registada e responsável. A data de comunicação aparece quando já foi registada. |

As versões adaptadas usam os prazos e estados do módulo. A comunicação usa o texto da decisão registada pelo administrador. A captura guarda a identificação e as secções do modelo na memória do documento. As capturas anteriores continuam a ser lidas no formato em que foram guardadas.
