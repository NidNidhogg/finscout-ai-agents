import { z } from 'zod';

export type AIProvider = 'gemini' | 'codex';
export type AITask = 'founders' | 'outreach';
export type AIBillingMode = 'provider_default' | 'subscription_only';

export function getAIProvider(task: AITask): AIProvider {
  return z.enum(['gemini', 'codex']).parse(
    process.env[task.toUpperCase() + '_PROVIDER'] ?? process.env.AI_PROVIDER ?? 'gemini',
  );
}

export function getAIModel(provider: AIProvider, task?: AITask): string {
  const taskModel = task ? process.env[task.toUpperCase() + '_MODEL']?.trim() : undefined;
  const providerModel = process.env[provider === 'codex' ? 'CODEX_MODEL' : 'GEMINI_MODEL']?.trim();
  return taskModel || providerModel || (provider === 'codex' ? 'codex-default' : 'gemini-2.5-flash');
}

export function getAIBillingMode(): AIBillingMode {
  const value = process.env.AI_BILLING_MODE ?? 'provider_default';
  if (value !== 'provider_default' && value !== 'subscription_only') {
    throw new Error('AI_BILLING_MODE must be provider_default or subscription_only.');
  }
  return value;
}

export function assertTaskBillingAllowed(task: AITask, provider: AIProvider): void {
  if (getAIBillingMode() !== 'subscription_only') return;
  if (provider !== 'codex') {
    throw new Error(task + ': subscription_only blocks the selected paid API provider. No fallback is allowed.');
  }
  // ChatGPT authentication excludes API-key billing, but does not prove that
  // purchased credits or account overages cannot be consumed. Do not guess.
  throw new Error(task + ': subscription_only is blocked: Codex credit/overage controls are unknown. ' +
    'ChatGPT login alone does not confirm included-allowance-only billing.');
}
