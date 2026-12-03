import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';

export class CodexError extends Error {
  constructor(
    message: string, readonly usage?: { inputTokens: number; outputTokens: number },
    readonly kind: 'provider' | 'response' = 'provider',
  ) {
    super(message);
    this.name = 'CodexError';
  }
}

export interface CodexResult {
  value: unknown;
  inputTokens: number;
  outputTokens: number;
}

interface CodexOptions {
  model?: string;
  command?: string;
  home?: string;
  timeoutMs?: number;
}

const EventSchema = z.object({ type: z.string() }).passthrough();
const UsageSchema = z.object({
  input_tokens: z.number().int().nonnegative(),
  output_tokens: z.number().int().nonnegative(),
});
const ItemSchema = z.object({ type: z.string() });

/** Runs the official CLI with ChatGPT authentication and structured output. */
export class CodexClient {
  private readonly command: string;
  private readonly model?: string;
  private readonly timeoutMs: number;
  private readonly environment: NodeJS.ProcessEnv;

  constructor(options: CodexOptions = {}) {
    this.command = options.command ?? process.env.CODEX_BIN ?? 'codex';
    this.model = options.model;
    this.timeoutMs = options.timeoutMs ?? 120_000;
    this.environment = { ...process.env };
    const home = options.home ?? process.env.FINSCOUT_CODEX_HOME;
    if (home) this.environment.CODEX_HOME = home;
    for (const key of [
      'OPENAI_API_KEY', 'CODEX_API_KEY', 'GEMINI_API_KEY',
      'ANTHROPIC_API_KEY', 'FIRECRAWL_API_KEY', 'X_BEARER_TOKEN',
    ]) {
      delete this.environment[key];
    }
  }

  private async execute(
    args: string[], cwd: string, input = '',
  ): Promise<{ stdout: string; stderr: string }> {
    return new Promise((resolve, reject) => {
      const child = execFile(this.command, args, {
        cwd,
        env: this.environment,
        encoding: 'utf8',
        timeout: this.timeoutMs,
        killSignal: 'SIGKILL',
        maxBuffer: 8 * 1024 * 1024,
      }, (error, stdout, stderr) => {
        if (error) {
          const detail = stdout + stderr;
          let message = 'Codex CLI failed. Check the selected model and CLI configuration.';
          if (error.code === 'ENOENT') message = 'Codex CLI is unavailable. Install the official Codex CLI.';
          else if (error.killed) message = 'Codex request timed out. The item remains available for retry.';
          else if (/401|unauthorized|sign.?in|log.?in|token.*refresh/i.test(detail)) {
            message = 'Codex authentication failed. Sign in to the selected Codex home with ChatGPT.';
          } else if (/quota|usage limit|rate.limit|429|credits/i.test(detail)) {
            message = 'Codex usage limit reached. Retry after the subscription quota resets.';
          }
          reject(new CodexError(message));
          return;
        }
        resolve({ stdout, stderr });
      });
      // A process that exits before reading stdin reports its error in the callback.
      child.stdin?.on('error', () => {});
      child.stdin?.end(input);
    });
  }

  async checkReady(): Promise<void> {
    const login = await this.execute(
      ['login', 'status', '-c', 'forced_login_method="chatgpt"'], os.tmpdir(),
    );
    if (!/logged in using chatgpt/i.test(login.stdout + login.stderr)) {
      throw new CodexError('Codex requires a ChatGPT login for subscription mode.');
    }
  }

  async generate(prompt: string, schema: Record<string, unknown>): Promise<CodexResult> {
    await this.checkReady();
    const directory = await mkdtemp(path.join(os.tmpdir(), 'finscout-codex-')).catch(() => {
      throw new CodexError('Codex could not create its workspace. Check the filesystem configuration.');
    });
    let observedUsage: { inputTokens: number; outputTokens: number } | undefined;
    try {
      const schemaPath = path.join(directory, 'schema.json');
      const replyPath = path.join(directory, 'reply.json');
      await writeFile(schemaPath, JSON.stringify(schema), { mode: 0o600 });
      const args = [
        'exec', '--ephemeral', '--ignore-user-config', '--sandbox', 'read-only',
        '--skip-git-repo-check', '--color', 'never', '--json',
        '-c', 'forced_login_method="chatgpt"', '-c', 'model_provider="openai"',
        '-c', 'web_search="disabled"',
      ];
      for (const feature of [
        'shell_tool', 'unified_exec', 'apps', 'plugins', 'hooks',
        'multi_agent', 'multi_agent_v2', 'browser_use', 'computer_use', 'code_mode_host',
      ]) {
        args.push('-c', 'features.' + feature + '=false');
      }
      if (this.model) args.push('--model', this.model);
      args.push('--output-schema', schemaPath, '--output-last-message', replyPath, '-');
      const response = await this.execute(args, directory, prompt);
      let completed = false;
      let inputTokens = 0;
      let outputTokens = 0;
      const events = response.stdout.split('\n').filter(Boolean).map(line => EventSchema.parse(JSON.parse(line)));
      for (const event of events) {
        if (event.type === 'turn.completed') {
          const usage = UsageSchema.parse(event.usage);
          completed = true;
          inputTokens += usage.input_tokens;
          outputTokens += usage.output_tokens;
          observedUsage = { inputTokens, outputTokens };
        }
      }
      for (const event of events) {
        if (event.type === 'item.completed') {
          const item = ItemSchema.parse(event.item);
          // Diagnostic items can precede a successfully completed, validated turn.
          if (!['agent_message', 'reasoning', 'error'].includes(item.type)) {
            throw new CodexError('Codex used a native tool (' + item.type +
              '). FinScout tasks require structured output only.');
          }
        }
      }
      if (!completed) throw new CodexError('Codex did not complete the requested turn.', undefined, 'response');
      return {
        value: JSON.parse(await readFile(replyPath, 'utf8')),
        inputTokens,
        outputTokens,
      };
    } catch (error) {
      if (error instanceof CodexError) throw new CodexError(error.message, error.usage ?? observedUsage, error.kind);
      const invalidResponse = error instanceof SyntaxError || error instanceof z.ZodError;
      throw new CodexError(invalidResponse
        ? 'Codex returned an invalid structured response.'
        : 'Codex could not prepare or read its response. Check the CLI and filesystem configuration.',
      observedUsage, invalidResponse ? 'response' : 'provider');
    } finally {
      await rm(directory, { recursive: true, force: true }).catch(() => {
        throw new CodexError('Codex workspace cleanup failed. Check the filesystem configuration.', observedUsage);
      });
    }
  }
}
