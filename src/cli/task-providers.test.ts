import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { openReviewDatabase } from '../review-queue/database';
import { makeProfile } from '../review-queue/__fixtures__/factories';

const root = path.resolve(__dirname, '../..');
let directory: string;
let db: Database.Database;
let env: NodeJS.ProcessEnv;
let trace: string;
function calls(): { kind: string; provider?: string; task?: string; model?: string; apiKeysPresent?: boolean }[] {
  return existsSync(trace) ? readFileSync(trace, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
}
function run(name: string, args: string[] = []) {
  return spawnSync(process.execPath, ['-r', require.resolve('ts-node/register'), path.join(root, 'src/cli', name + '.ts'), ...args],
    { cwd: directory, env, encoding: 'utf8', timeout: 20_000 });
}
function output(result: ReturnType<typeof run>): string { return String(result.stdout) + String(result.stderr); }
function snapshot() { return { queue: db.prepare('SELECT * FROM queue_items').all(), runs: db.prepare('SELECT * FROM agent_runs').all() }; }

beforeEach(() => {
  directory = mkdtempSync(path.join(os.tmpdir(), 'finscout-task-providers-'));
  trace = path.join(directory, 'calls.jsonl');
  db = openReviewDatabase(path.join(directory, 'queue.db'));
  const profile = makeProfile({
    company: { name: 'Fixture', normalizedName: 'fixture', websiteUrl: 'https://fixture.example' },
    sources: { websiteCrawl: { lastFetched: new Date().toISOString(), pagesCrawled: ['https://fixture.example'], fetcher: 'fixture' } },
    funding: { claimed: { amountUSD: 5_000_000, stage: 'seed' } },
    product: { stackMentions: ['Solidity'], architectureTerms: ['settlement'], antiSignalTerms: [], competencyCellMatches: [], evidence: [] },
    rawContent: { websiteMarkdown: { 'https://fixture.example': 'Alice Example is the co-founder and CTO. We use Solidity.' } },
  });
  db.prepare("INSERT INTO queue_items(id,profile_json,status,enqueued_at) VALUES (?,?,'pending',?)")
    .run(profile.id, JSON.stringify(profile), new Date().toISOString());
  const founder = { founders: [{ name: 'Alice Example', role: 'co-founder and CTO', xHandle: '', linkedinUrl: '', githubUrl: '', bioSnippet: '', isFoundingEngineer: false }] };
  const text = 'SUBJECT: settlement risk\n\nHey Alice,\nYour docs describe Solidity. Settlement may drift. iDECP can review the architecture. Would a short review help?\nBaron';
  const codex = path.join(directory, 'fixture-codex');
  writeFileSync(codex, [
    '#!/usr/bin/env node', 'const fs=require("node:fs"),args=process.argv.slice(2);',
    'const log=value=>fs.appendFileSync(process.env.TASK_TEST_TRACE,JSON.stringify(value)+"\\n");',
    'if(args[0]==="login"){log({kind:"login"});if(process.env.TASK_TEST_LOGIN==="expired"){console.error("401 login expired");process.exit(1);} console.log("Logged in using ChatGPT");process.exit(0);}',
    'const prompt=fs.readFileSync(0,"utf8"),task=prompt.startsWith("Extract founder")?"founders":"outreach";',
    'log({kind:"model",provider:"codex",task,model:args.includes("--model")?args[args.indexOf("--model")+1]:"CLI-default",apiKeysPresent:Boolean(process.env.OPENAI_API_KEY||process.env.GEMINI_API_KEY||process.env.CODEX_API_KEY)});',
    'if(process.env.TASK_TEST_EXEC_FAIL){console.error(process.env.TASK_TEST_EXEC_FAIL==="quota"?"429 quota exhausted":"401 token refresh failed");process.exit(1);}',
    'fs.writeFileSync(args[args.indexOf("--output-last-message")+1],JSON.stringify(task==="founders"?' + JSON.stringify(founder) + ':{text:' + JSON.stringify(text) + ',toolCalls:[]}));',
    'console.log(JSON.stringify({type:"turn.completed",usage:{input_tokens:12,output_tokens:3}}));',
  ].join('\n'), { mode: 0o755 });
  const preload = path.join(directory, 'fixtures.cjs');
  writeFileSync(preload, [
    'const fs=require("node:fs"),root=' + JSON.stringify(root) + ';',
    'const log=value=>fs.appendFileSync(process.env.TASK_TEST_TRACE,JSON.stringify(value)+"\\n");',
    'globalThis.fetch=async()=>{log({kind:"forbidden-network"});throw Error("Live requests disabled in fixture");};',
    'require("node:net").Socket.prototype.connect=function(){log({kind:"forbidden-network"});throw Error("Live sockets disabled in fixture");};',
    'const id=require.resolve("@google/genai",{paths:[root]}),actual=require(id);',
    'class FixtureGemini { constructor(){this.models={generateContent:async request=>{',
    'const task=typeof request.contents==="string"?"founders":"outreach";log({kind:"model",provider:"gemini",task,model:request.model});',
    'const response=new actual.GenerateContentResponse();response.candidates=[{content:{role:"model",parts:[{text:task==="founders"?' + JSON.stringify(JSON.stringify(founder)) + ':' + JSON.stringify(text) + '}]}}];response.usageMetadata={promptTokenCount:12,candidatesTokenCount:3};return response;}};} }',
    'require.cache[id].exports={...actual,GoogleGenAI:FixtureGemini};',
  ].join('\n'));
  const home = path.join(directory, 'synthetic-codex-home');
  mkdirSync(home);
  env = { ...process.env, AI_PROVIDER: 'codex', FOUNDERS_PROVIDER: 'codex', OUTREACH_PROVIDER: 'codex',
    AI_BILLING_MODE: 'provider_default', CODEX_BIN: codex, FINSCOUT_CODEX_HOME: home,
    REVIEW_DB_PATH: path.join(directory, 'queue.db'), GEMINI_API_KEY: '', OPENAI_API_KEY: 'fixture-openai-secret',
    FIRECRAWL_API_KEY: 'fixture-crawl-secret', X_BEARER_TOKEN: 'fixture-x-secret', TASK_TEST_TRACE: trace,
    TS_NODE_PROJECT: path.join(root, 'tsconfig.json'), TS_NODE_TRANSPILE_ONLY: '1',
    NODE_OPTIONS: [process.env.NODE_OPTIONS, '--require=' + preload].filter(Boolean).join(' '),
    npm_config_update_notifier: 'false', npm_config_offline: 'true', npm_config_cache: path.join(directory, 'npm-cache'),
  };
  for (const key of ['CODEX_MODEL', 'GEMINI_MODEL', 'FOUNDERS_MODEL', 'OUTREACH_MODEL', 'TASK_TEST_EXEC_FAIL', 'TASK_TEST_LOGIN']) delete env[key];
});
afterEach(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });

test.each(['founders', 'outreach'])('doctor --task %s checks only selected Codex credentials and never calls a model', task => {
  env[task === 'founders' ? 'OUTREACH_PROVIDER' : 'FOUNDERS_PROVIDER'] = 'invalid-unselected-provider';
  const result = run('providers-doctor', ['--task', task]);
  expect(result.status).toBe(0);
  expect(output(result)).toContain('CLI default (actual model unknown)');
  expect(output(result)).toContain('quota unknown');
  expect(output(result)).toContain('credit/overage controls unknown');
  expect(calls()).toEqual([{ kind: 'login' }]);
  expect(output(result)).not.toContain('fixture-openai-secret');
});
test('doctor checks both tasks even if the first fails, and does not print API credentials', () => {
  env.FOUNDERS_PROVIDER = 'gemini';
  const first = run('providers-doctor');
  expect(first.status).toBe(1);
  expect(output(first)).toContain('founders:');
  expect(output(first)).toContain('outreach: runtime available');
  env.GEMINI_API_KEY = 'fixture-gemini-secret';
  env.TASK_TEST_LOGIN = 'expired';
  const selected = run('providers-doctor', ['--task', 'founders']);
  expect(selected.status).toBe(0);
  expect(output(selected)).toContain('API key configured (not verified)');
  expect(output(selected)).not.toContain('fixture-gemini-secret');
  expect(calls()).toEqual([{ kind: 'login' }]);
});
test('the npm doctor entry point supports --task without model generation', () => {
  const result = spawnSync('npm', ['run', 'providers:doctor', '--', '--task', 'founders'],
    { cwd: root, env, encoding: 'utf8', timeout: 20_000 });
  expect(result.status).toBe(0);
  expect(output(result)).toContain('founders: codex');
  expect(calls()).toEqual([{ kind: 'login' }]);
});
test.each([['--task'], ['--task', 'other'], ['--task', 'founders', '--extra']])('doctor rejects invalid arguments %j before provider checks', (...args) => {
  const result = run('providers-doctor', args);
  expect(result.status).toBe(1);
  expect(output(result)).toContain('Usage:');
  expect(calls()).toEqual([]);
});
test.each([['codex', 'gemini'], ['gemini', 'codex'], ['codex', 'codex'], ['gemini', 'gemini']])(
  'real stage CLIs use independent models for founders=%s outreach=%s without fallback', (founders, outreach) => {
    env.FOUNDERS_PROVIDER = founders;
    env.OUTREACH_PROVIDER = outreach;
    env.FOUNDERS_MODEL = 'founder-model';
    env.OUTREACH_MODEL = 'outreach-model';
    env.CODEX_MODEL = 'shared-codex-model';
    env.GEMINI_MODEL = 'shared-gemini-model';
    if (founders === 'gemini' || outreach === 'gemini') env.GEMINI_API_KEY = 'fixture-gemini-secret';
    const extracted = run('enrich-pending');
    expect({ status: extracted.status, stderr: extracted.stderr }).toEqual({ status: 0, stderr: '' });
    const generated = run('generate-outreach');
    expect({ status: generated.status, stderr: generated.stderr }).toEqual({ status: 0, stderr: '' });
    expect(calls().filter(call => call.kind === 'model')).toMatchObject([
      { provider: founders, task: 'founders', model: 'founder-model' },
      { provider: outreach, task: 'outreach', model: 'outreach-model' },
    ]);
    expect(calls().filter(call => call.provider === 'codex').every(call => call.apiKeysPresent === false)).toBe(true);
    expect(calls().some(call => call.kind === 'forbidden-network')).toBe(false);
    expect(db.prepare('SELECT model,provider FROM agent_runs').get()).toEqual({ model: 'outreach-model', provider: outreach });
    expect(db.prepare('SELECT status FROM queue_items').pluck().get()).toBe('drafted');
    expect(output(extracted) + output(generated)).not.toMatch(/fixture-(openai|gemini|crawl|x)-secret/);
  }, 40_000,
);
test.each(['founders', 'outreach'])('an expired stored login blocks %s before touching the queue', task => {
  env.TASK_TEST_LOGIN = 'expired';
  const before = snapshot();
  const diagnosis = run('providers-doctor', ['--task', task]);
  expect(diagnosis.status).toBe(1);
  const result = run(task === 'founders' ? 'enrich-pending' : 'generate-outreach');
  expect(result.status).toBe(1);
  expect(snapshot()).toEqual(before);
  expect(calls().some(call => call.kind === 'model')).toBe(false);
});
test.each([['founders', 'quota'], ['outreach', 'quota'], ['founders', 'auth'], ['outreach', 'auth']])('%s %s failure makes no paid fallback and retains queued work', (task, failure) => {
  env.TASK_TEST_EXEC_FAIL = failure;
  env.GEMINI_API_KEY = 'fixture-gemini-secret'; // A configured paid alternative must remain unused.
  if (task === 'outreach') db.prepare("UPDATE queue_items SET status='reviewed'").run();
  const diagnosis = run('providers-doctor', ['--task', task]);
  expect(diagnosis.status).toBe(0); // Status-only diagnostics cannot know the quota.
  expect(output(diagnosis)).toContain('quota unknown');
  const result = run(task === 'founders' ? 'enrich-pending' : 'generate-outreach');
  expect(result.status).toBe(1);
  expect(output(result)).toContain(failure === 'quota' ? 'usage limit' : 'authentication failed');
  expect(db.prepare('SELECT status FROM queue_items').pluck().get()).toBe(task === 'founders' ? 'pending' : 'reviewed');
  expect(calls().filter(call => call.kind === 'model')).toMatchObject([{ provider: 'codex', apiKeysPresent: false }]);
  expect(calls().some(call => call.kind === 'forbidden-network' || call.provider === 'gemini')).toBe(false);
});
test.each([['founders', 'gemini'], ['outreach', 'gemini'], ['founders', 'codex'], ['outreach', 'codex']])(
  'subscription_only rejects %s/%s before opening a database or making any provider request', (task, provider) => {
    env.AI_BILLING_MODE = 'subscription_only';
    env[task.toUpperCase() + '_PROVIDER'] = provider;
    env.GEMINI_API_KEY = 'fixture-gemini-secret';
    const before = snapshot();
    const missingDb = path.join(directory, 'must-not-create.db');
    env.REVIEW_DB_PATH = missingDb;
    const result = run(task === 'founders' ? 'enrich-pending' : 'generate-outreach');
    expect(result.status).toBe(1);
    expect(output(result)).toContain('subscription_only');
    expect(existsSync(missingDb)).toBe(false);
    expect(snapshot()).toEqual(before);
    expect(calls()).toEqual([]);
  },
);
