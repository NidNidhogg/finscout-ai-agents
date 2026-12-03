import { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CodexClient } from './CodexClient';

let directory: string;
let command: string;
let trace: string;
const originalEnvironment = { ...process.env };

beforeEach(() => {
  directory = mkdtempSync(path.join(os.tmpdir(), 'finscout-codex-test-'));
  command = path.join(directory, 'codex');
  trace = path.join(directory, 'trace.json');
  process.env.CODEX_TEST_TRACE = trace;
  process.env.OPENAI_API_KEY = 'test-api-key';
  process.env.GEMINI_API_KEY = 'test-gemini-key';
  writeFileSync(command, [
    '#!/usr/bin/env node',
    'const fs = require("node:fs");',
    'const args = process.argv.slice(2);',
    'if (args[0] === "login") {',
    '  console.log(process.env.CODEX_TEST_MODE === "api" ? "Logged in using an API key" : "Logged in using ChatGPT");',
    '  process.exit(0);',
    '}',
    'const input = fs.readFileSync(0, "utf8");',
    'fs.writeFileSync(process.env.CODEX_TEST_TRACE, JSON.stringify({args, input, cwd: process.cwd(), apiKey: process.env.OPENAI_API_KEY, geminiKey: process.env.GEMINI_API_KEY}));',
    'if (process.env.CODEX_TEST_MODE === "timeout") { setInterval(() => {}, 1000); } else {',
    '  if (process.env.CODEX_TEST_MODE === "quota") { console.error("429 quota exhausted"); process.exit(1); }',
    '  const reply = args[args.indexOf("--output-last-message") + 1];',
    '  if(process.env.CODEX_TEST_MODE!=="missing")fs.writeFileSync(reply, process.env.CODEX_TEST_MODE === "invalid" ? "invalid json" : JSON.stringify({reply: "ok"}));',
    '  if (process.env.CODEX_TEST_MODE === "tool") console.log(JSON.stringify({type:"item.completed", item:{type:"command_execution"}}));',
    '  if (process.env.CODEX_TEST_MODE === "diagnostic") console.log(JSON.stringify({type:"item.completed", item:{type:"error", message:"diagnostic"}}));',
    '  console.log(JSON.stringify({type:"turn.completed", usage:{input_tokens:10, output_tokens:5}}));',
    '}',
    '',
  ].join('\n'), { mode: 0o755 });
});

afterEach(() => {
  process.env = { ...originalEnvironment };
  rmSync(directory, { recursive: true, force: true });
});

test('uses ChatGPT authentication, structured output, and cleans temporary data', async () => {
  const result = await new CodexClient({ command, model: 'test-model' })
    .generate('test prompt', { type: 'object' });
  expect(result).toEqual({ value: { reply: 'ok' }, inputTokens: 10, outputTokens: 5 });
  const captured = JSON.parse(readFileSync(trace, 'utf8'));
  expect(captured.input).toBe('test prompt');
  expect(captured.args).toEqual(expect.arrayContaining([
    'forced_login_method="chatgpt"', 'model_provider="openai"',
    'features.shell_tool=false', 'features.apps=false', '--model', 'test-model',
  ]));
  expect(captured.apiKey).toBeUndefined();
  expect(captured.geminiKey).toBeUndefined();
  expect(existsSync(captured.cwd)).toBe(false);
});

test('rejects API-key authentication before requesting a model response', async () => {
  process.env.CODEX_TEST_MODE = 'api';
  await expect(new CodexClient({ command }).generate('prompt', {}))
    .rejects.toThrow('requires a ChatGPT login');
  expect(existsSync(trace)).toBe(false);
});

test('accepts a completed response after a CLI diagnostic item', async () => {
  process.env.CODEX_TEST_MODE = 'diagnostic';
  await expect(new CodexClient({ command }).generate('prompt', {}))
    .resolves.toMatchObject({ value: { reply: 'ok' } });
});

test.each(['invalid', 'tool'])('retains completed usage when %s output is rejected', async (mode) => {
  process.env.CODEX_TEST_MODE = mode;
  await expect(new CodexClient({ command }).generate('prompt', {})).rejects
    .toMatchObject({ usage: { inputTokens: 10, outputTokens: 5 } });
});

test('a missing response file is a configuration failure that retains observed usage', async () => {
  process.env.CODEX_TEST_MODE = 'missing';
  await expect(new CodexClient({ command }).generate('prompt', {})).rejects
    .toMatchObject({ kind: 'provider', usage: { inputTokens: 10, outputTokens: 5 } });
});

test.each([
  ['quota', 'usage limit reached'],
  ['invalid', 'invalid structured response'],
  ['tool', 'used a native tool'],
  ['timeout', 'timed out'],
])('handles %s and removes its temporary workspace', async (mode, message) => {
  process.env.CODEX_TEST_MODE = mode;
  await expect(new CodexClient({ command, timeoutMs: 500 }).generate('prompt', {}))
    .rejects.toThrow(message);
  const captured = JSON.parse(readFileSync(trace, 'utf8'));
  expect(existsSync(captured.cwd)).toBe(false);
});
