import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { AppError } from '../../../shared/errors/app.error';
import type { CompanyChatMessage } from '../domain/company-chat';

export interface CompanyAnswerGateway {
  answer(messages: CompanyChatMessage[], instructions: string): Promise<string>;
}

const failure = () => new AppError('O fornecedor do assistente está indisponível.', 503, 'ASSISTANT_UNAVAILABLE');
const responseSchema = z.object({ output: z.array(z.object({
  type: z.string(), role: z.string().optional(),
  content: z.array(z.object({ type: z.string(), text: z.string().optional() })).optional(),
})) });

export class CompanyResponsesGateway implements CompanyAnswerGateway {
  async answer(messages: CompanyChatMessage[], instructions: string) {
    try {
      const endpoint = new URL(process.env.AI_ASSISTANT_ENDPOINT ?? '');
      const model = process.env.AI_ASSISTANT_MODEL?.trim();
      const keyFile = process.env.AI_ASSISTANT_API_KEY_FILE?.trim();
      const key = (keyFile ? await readFile(keyFile, 'utf8') : process.env.AI_ASSISTANT_API_KEY)?.trim();
      if (!model || !key || endpoint.username || endpoint.password ||
          (endpoint.protocol !== 'https:' && !(process.env.NODE_ENV !== 'production' && endpoint.protocol === 'http:')))
        throw failure();
      const response = await fetch(endpoint, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(20_000),
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
        body: JSON.stringify({ model, instructions, store: false, max_output_tokens: 1200,
          input: messages.map(message => ({ role: message.role, content: message.parts.map(part =>
            ({ type: 'input_text', text: part.text })) })) }),
      });
      if (!response.ok) throw failure();
      const result = responseSchema.parse(await response.json());
      const text = result.output.filter(item => item.type === 'message' && item.role === 'assistant')
        .flatMap(item => item.content ?? []).filter(item => item.type === 'output_text')
        .map(item => item.text).join('\n').trim();
      if (!text || text.length > 8_000) throw failure();
      return text;
    } catch {
      throw failure();
    }
  }
}
