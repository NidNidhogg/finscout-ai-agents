import 'dotenv/config';
import { getAIModel, getAIProvider } from '../config/ai-provider';
import { CodexClient } from '../services/CodexClient';

async function main(): Promise<void> {
  for (const task of ['founders', 'outreach'] as const) {
    const provider = getAIProvider(task);
    const model = getAIModel(provider);
    if (provider === 'codex') {
      await new CodexClient().checkReady();
      console.log(task + ': codex · stored ChatGPT login · ' + model + ' · quota unknown');
    } else {
      if (!process.env.GEMINI_API_KEY) throw new Error('GEMINI_API_KEY is required for Gemini.');
      console.log(task + ': gemini · API billing · ' + model);
    }
  }
}

main().catch((error: unknown) => {
  console.error('[providers-doctor]', error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
