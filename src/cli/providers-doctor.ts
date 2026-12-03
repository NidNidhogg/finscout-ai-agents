import 'dotenv/config';
import { assertTaskBillingAllowed, getAIBillingMode, getAIModel, getAIProvider } from '../config/ai-provider';
import type { AITask } from '../config/ai-provider';
import { CodexClient } from '../services/CodexClient';

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  let tasks: AITask[] = ['founders', 'outreach'];
  if (args.length) {
    if (args.length !== 2 || args[0] !== '--task' || !['founders', 'outreach'].includes(args[1]!)) {
      throw new Error('Usage: npm run providers:doctor -- [--task founders|outreach]');
    }
    tasks = [args[1] as AITask];
  }
  for (const task of tasks) {
    try {
      const provider = getAIProvider(task);
      const model = getAIModel(provider, task);
      const displayModel = provider === 'codex' && model === 'codex-default'
        ? 'CLI default (actual model unknown)' : model;
      console.log(`${task}: ${provider} · model: ${displayModel} · policy: ${getAIBillingMode()}`);
      console.log(`${task}: quota unknown · credit/overage controls unknown · model access unverified`);
      if (provider === 'codex') {
        await new CodexClient({ model: model === 'codex-default' ? undefined : model }).checkReady();
        console.log(`${task}: runtime available · ChatGPT login detected · billing: ChatGPT plan (credits/overages unknown)`);
      } else {
        require.resolve('@google/genai');
        if (!process.env.GEMINI_API_KEY) throw new Error('GEMINI_API_KEY is required for the selected Gemini stage.');
        console.log(`${task}: SDK available · API key configured (not verified) · billing: Gemini API · API reachability unknown`);
      }
      assertTaskBillingAllowed(task, provider);
    } catch (error) {
      console.error(`[providers-doctor] ${task}: readiness failed: ` + (error instanceof Error ? error.message : 'Provider check failed.'));
      process.exitCode = 1;
    }
  }
}

main().catch((error: unknown) => {
  console.error('[providers-doctor]', error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
