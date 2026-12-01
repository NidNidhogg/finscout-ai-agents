import { z } from 'zod';

export type AIProvider = 'gemini' | 'codex';

export function getAIProvider(task: 'founders' | 'outreach'): AIProvider {
  return z.enum(['gemini', 'codex']).parse(
    process.env[task.toUpperCase() + '_PROVIDER'] ?? process.env.AI_PROVIDER ?? 'gemini',
  );
}

export function getAIModel(provider: AIProvider): string {
  return provider === 'codex'
    ? process.env.CODEX_MODEL ?? 'codex-default'
    : process.env.GEMINI_MODEL ?? 'gemini-2.5-flash';
}
