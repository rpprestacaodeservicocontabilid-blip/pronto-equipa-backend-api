import {
  anonymizeChat, claimsBusinessDecision, companyChat, createChatRedactor, requestsBusinessDecision,
} from '../../modules/ai-assistant/domain/company-chat';
import { CompanyResponsesGateway } from '../../modules/ai-assistant/infrastructure/company-responses-gateway';
import {
  administrativeEligibility, administrativeMonthRange, administrativeParameter, type ParameterState,
} from '../../modules/legal-rules/domain/administrative-parameters';

const message = (length: number, role = 'user') => ({
  role, parts: [{ type: 'text', text: 'x'.repeat(length) }],
});

describe('governança administrativa', () => {
  const irt = { category: 'IRT', title: 'IRT', source: 'Fonte', effectiveFrom: '2028-02-01', effectiveTo: '2028-02-29' } as const;
  const inss = { ...irt, category: 'INSS', effectiveTo: null } as const;
  const validated = <T extends typeof irt | typeof inss>(parameter: T) =>
    ({ ...parameter, state: 'VALIDATED' as ParameterState });

  it('exige validação de ambas as categorias durante todo o mês civil', () => {
    const { start, end } = administrativeMonthRange('2028-02');
    expect({ start, end }).toEqual({ start: '2028-02-01', end: '2028-02-29' });
    expect(administrativeEligibility([validated(irt), validated(inss)], start, end).eligible).toBe(true);
    expect(administrativeEligibility([validated(irt), { ...validated(inss), state: 'REVOKED' }], start, end).eligible).toBe(false);
    expect(administrativeEligibility([{ ...validated(irt), effectiveTo: '2028-02-28' }, validated(inss)], start, end).eligible).toBe(false);
    expect(administrativeParameter.safeParse({ ...irt, effectiveFrom: '2026-02-29' }).success).toBe(false);
    expect(administrativeParameter.safeParse({ ...irt, effectiveTo: '2028-01-31' }).success).toBe(false);
  });

  it('confere separadamente os limites de mensagens, partes e histórico', () => {
    const accepts = (...messages: ReturnType<typeof message>[]) => companyChat.safeParse({ messages }).success;
    expect(accepts(...Array.from({ length: 30 }, () => message(1)))).toBe(true);
    expect(accepts(...Array.from({ length: 31 }, () => message(1)))).toBe(false);
    expect(accepts(message(8_000))).toBe(true);
    expect(accepts(message(8_001))).toBe(false);
    expect(accepts(...Array.from({ length: 6 }, () => message(8_000)), message(2_000))).toBe(true);
    expect(accepts(...Array.from({ length: 6 }, () => message(8_000)), message(2_001))).toBe(false);
    expect(accepts(message(1, 'user'), message(1, 'assistant'))).toBe(false);
    expect(accepts(message(1, 'system'), message(1))).toBe(false);
  });

  it('mascara identificadores conhecidos e mantém a distinção entre consulta e acção', () => {
    const raw = 'JOAO Conceição, F1, pessoa@teste.example e telefone 923 456 789.';
    const { messages } = companyChat.parse({ messages: [{ role: 'user', parts: [{ type: 'text', text: raw }] }] });
    const [entry] = anonymizeChat(messages, createChatRedactor(['João Conceição', 'F1']))!;
    expect(entry.parts[0].text).toMatch(/^•• ••, ••, •• e telefone ••\.?$/);
    expect(requestsBusinessDecision('Aprove o pagamento.')).toBe(true);
    expect(requestsBusinessDecision('Como aprovar o pagamento?')).toBe(false);
    expect(claimsBusinessDecision('O pagamento foi autorizado.')).toBe(true);
    expect(claimsBusinessDecision('A transferência foi efectuada.')).toBe(true);
  });

  it('envia texto e instruções ao fornecedor com store desactivado e sem ferramentas', async () => {
    const environment = jest.replaceProperty(process, 'env', { ...process.env,
      AI_ASSISTANT_ENDPOINT: 'https://assistant.test/v1/responses', AI_ASSISTANT_MODEL: 'fixture',
      AI_ASSISTANT_API_KEY: 'test-only', AI_ASSISTANT_API_KEY_FILE: '',
    });
    const send = jest.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({
      output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Resposta de teste' }] }],
    }));
    try {
      const { messages } = companyChat.parse({ messages: [message(1)] });
      await expect(new CompanyResponsesGateway().answer(messages, 'Consulta informativa')).resolves.toBe('Resposta de teste');
      const [url, request] = send.mock.calls[0];
      expect(String(url)).toBe('https://assistant.test/v1/responses');
      expect(request).toMatchObject({ method: 'POST', redirect: 'error' });
      const body = JSON.parse(String(request?.body));
      expect(body).toMatchObject({ model: 'fixture', store: false, instructions: 'Consulta informativa',
        input: [{ role: 'user', content: [{ type: 'input_text', text: 'x' }] }],
      });
      expect(body).not.toHaveProperty('tools');
    } finally {
      send.mockRestore();
      environment.restore();
    }
  });
});
