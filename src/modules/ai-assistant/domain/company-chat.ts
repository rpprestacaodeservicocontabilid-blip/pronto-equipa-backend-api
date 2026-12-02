import { z } from 'zod';
import { AiSafetyPolicyService } from './services/ai-safety-policy.service';

const part = z.object({ type: z.literal('text'), text: z.string().min(1).max(8000).refine(text => Boolean(text.trim())) }).strict();
const message = z.object({ role: z.enum(['user', 'assistant']), parts: z.array(part).min(1) }).strict();
export const companyChat = z.object({ messages: z.array(message).min(1).max(30) }).strict().superRefine((input, context) => {
  const { messages } = input;
  if (messages[messages.length - 1]?.role !== 'user')
    context.addIssue({ code: 'custom', path: ['messages'], message: 'A última mensagem deve ser do utilizador.' });
  if (textLength(messages) > 50_000)
    context.addIssue({ code: 'custom', path: ['messages'], message: 'O histórico admite até 50.000 caracteres.' });
});
export type CompanyChatMessage = z.infer<typeof message>;
const textLength = (messages: CompanyChatMessage[]) =>
  messages.reduce((total, entry) => total + entry.parts.reduce((sum, item) => sum + item.text.length, 0), 0);
const normalized = (text: string) => text.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();
const words = /[\p{L}\p{M}\p{N}]+/gu;
const ordinaryWords = new Set([
  'empresa', 'grupo', 'comercio', 'sociedade', 'limitada', 'servicos', 'avenida', 'rua', 'largo',
  'ao', 'as', 'da', 'das', 'de', 'do', 'dos', 'em', 'na', 'no', 'os', 'um', 'uma',
]);
const privatePatterns = [
  /-----BEGIN [^-\r\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-\r\n]*PRIVATE KEY-----|$)/gi,
  /\b(?:sk-(?:proj-)?[\w-]{16,}|gh[pousr]_[\w-]{20,}|AKIA[0-9A-Z]{16})\b/g,
  /\b(?:chave|senha|password|token|credencial|morada|endere[cç]o|nif|niss|iban)\s*[:=]\s*[^\r\n,;]+/giu,
  /\b(?:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\b/gi,
  /[\p{L}\p{N}.%+_-]+@[\p{L}\p{N}.-]+\.[\p{L}]{2,}/gu,
  /\bAO\s*\d{2}(?:[ .-]*\d){21}\b/gi,
  /\b\d{5,14}\s*[A-Z]{2}\s*\d{2,4}\b/gi,
  /(?:\+244\s*)?\b(?:\d[ .-]*){9,14}\b/g,
];

export function createChatRedactor(identifiers: string[], safety = new AiSafetyPolicyService()) {
  const names = new Set(identifiers.flatMap(value => normalized(value).match(words) ?? [])
    .filter(token => token.length >= 2 && !ordinaryWords.has(token)));
  return (input: string) => {
    let text = input.normalize('NFKC');
    for (const rule of privatePatterns) text = text.replace(rule, '••');
    return safety.redactSecrets(text).replace(words, token => names.has(normalized(token)) ? '••' : token);
  };
}

export function anonymizeChat(messages: CompanyChatMessage[], redact: (value: string) => string) {
  const sanitized = messages.map(message => ({ ...message, parts: message.parts.map(part => ({ ...part, text: redact(part.text) })) }));
  // Normalisation and redaction may change the number of UTF-16 characters.
  const checked = companyChat.safeParse({ messages: sanitized });
  return checked.success ? checked.data.messages : null;
}

export function requestsBusinessDecision(text: string) {
  return text.split(/[.!?\n]+/).some(sentence =>
    /\b(?:autoriz(?:a|ar|e)|aprov(?:a|ar|e)|execut(?:a|ar|e)|apli(?:ca|car|que)|efe(?:c)?tu(?:a|ar|e)|pa(?:ga|gar|gue)|decida|despe[cç]a)\b.{0,60}\b(?:pagamentos?|sal[áa]rios?|descontos?|san[cç][aã]o|san[cç][oõ]es|despedimentos?|decis[aã]o|transfer[eê]ncias?)\b/i
      .test(sentence) && !/^\s*(?:como|quem|quando|o que|qual|quais)\b/i.test(sentence));
}

export function claimsBusinessDecision(text: string) {
  return /\b(?:autorizei|aprovei|executei|paguei|despedi|apliquei|registei|efe(?:c)?tuei)\b[^.!?\n]{0,50}\b(?:pagamentos?|folha|sal[áa]rios?|descontos?|san[cç][aã]o|despedimentos?|decis[aã]o|transfer[eê]ncias?)\b/i.test(text) ||
    /\b(?:pagamento|desconto|san[cç][aã]o|despedimento|decis[aã]o|transfer[eê]ncia)\b[^.!?\n]{0,50}\b(?:foi|est[áa])\s+(?:autorizad[oa]|aprova(?:d[oa])|executad[oa]|aplicad[oa]|registad[oa]|efe(?:c)?tuad[oa]|pag[oa])\b/i.test(text);
}
