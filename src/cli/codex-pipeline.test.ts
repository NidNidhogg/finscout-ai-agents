import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { createReviewQueue } from '../review-queue/ReviewQueue';
import { makeProfile } from '../review-queue/__fixtures__/factories';

const root = path.resolve(__dirname, '../..');
let directory: string;
let db: Database.Database;
let environment: NodeJS.ProcessEnv;
let id: string;

beforeEach(async () => {
  directory = mkdtempSync(path.join(os.tmpdir(), 'finscout-cli-codex-test-'));
  const command = path.join(directory, 'fake-codex');
  writeFileSync(command, [
    '#!/usr/bin/env node',
    'const fs = require("node:fs");',
    'const args = process.argv.slice(2);',
    'if (args[0] === "login") { console.log("Logged in using ChatGPT"); process.exit(0); }',
    'const prompt = fs.readFileSync(0, "utf8");',
    'if (process.env.MODEL_TRACE) fs.appendFileSync(process.env.MODEL_TRACE,"generate\\n");',
    'const file = args[args.indexOf("--output-last-message") + 1];',
    'if (process.env.FAKE_CODEX_QUOTA) { console.error("429 quota exceeded"); process.exit(1); }',
    'const value = prompt.startsWith("Extract founder")',
    '  ? {founders:[{name:"Alice Example",role:"co-founder and CTO",xHandle:"",linkedinUrl:"",githubUrl:"",bioSnippet:"",isFoundingEngineer:false}]}',
    '  : {text:"SUBJECT: settlement risk\\n\\nHey Alice,\\n\\nYour docs describe Solidity. Settlement may drift. iDECP can review the architecture. Would a short review help?\\n\\nBaron",toolCalls:[]};',
    'fs.writeFileSync(file, JSON.stringify(value));',
    'console.log(JSON.stringify({type:"turn.completed", usage:{input_tokens:100,output_tokens:20}}));',
    '',
  ].join('\n'), { mode: 0o755 });
  const dbPath = path.join(directory, 'queue.db');
  db = new Database(dbPath);
  const queue = createReviewQueue({ db });
  const profile = makeProfile({
    company: { name: 'Fixture', normalizedName: 'fixture', websiteUrl: 'https://fixture.example' },
    sources: {
      websiteCrawl: {
        lastFetched: new Date().toISOString(), pagesCrawled: ['https://fixture.example'], fetcher: 'fixture',
      },
    },
    funding: { claimed: { amountUSD: 5_000_000, stage: 'seed' } },
    product: {
      stackMentions: ['Solidity'], architectureTerms: ['settlement'],
      antiSignalTerms: [], competencyCellMatches: [], evidence: [],
    },
    rawContent: {
      websiteMarkdown: { 'https://fixture.example': 'Alice Example is the co-founder and CTO. We use Solidity.' },
    },
  });
  id = profile.id;
  await queue.push(profile);
  environment = {
    ...process.env,
    AI_PROVIDER: 'codex', FOUNDERS_PROVIDER: 'codex', OUTREACH_PROVIDER: 'codex',
    CODEX_BIN: command, REVIEW_DB_PATH: dbPath,
    GEMINI_API_KEY: '', FIRECRAWL_API_KEY: '', X_BEARER_TOKEN: '',
    TS_NODE_PROJECT: path.join(root, 'tsconfig.json'),
    TS_NODE_TRANSPILE_ONLY: '1',
  };
  delete environment.FAKE_CODEX_QUOTA;
});

afterEach(() => {
  db.close();
  rmSync(directory, { recursive: true, force: true });
});

function runCLI(name: string): ReturnType<typeof spawnSync> {
  return spawnSync(process.execPath, [
    '-r', require.resolve('ts-node/register'), path.join(root, 'src/cli', name + '.ts'),
  ], { cwd: directory, env: environment, encoding: 'utf8', timeout: 20_000 });
}

test('normal CLIs enrich cached evidence and persist a Codex draft without API keys', () => {
  const enriched = runCLI('enrich-pending');
  expect({ status: enriched.status, stderr: enriched.stderr }).toEqual({ status: 0, stderr: '' });
  const generated = runCLI('generate-outreach');
  expect({ status: generated.status, stderr: generated.stderr }).toEqual({ status: 0, stderr: '' });
  const row = db.prepare('SELECT status, profile_json, draft_score FROM queue_items WHERE id = ?').get(id) as {
    status: string; profile_json: string; draft_score: number;
  };
  expect(row.status).toBe('drafted');
  expect(JSON.parse(row.profile_json).team.founders[0].name).toBe('Alice Example');
  expect(row.draft_score).toBe(1);
  const run = db.prepare('SELECT provider, billing_source, cost_usd_known FROM agent_runs').get();
  expect(run).toEqual({ provider: 'codex', billing_source: 'chatgpt_subscription', cost_usd_known: 0 });
}, 30_000);

test('a quota error makes the CLI fail and preserves reviewed work for retry', () => {
  db.prepare("UPDATE queue_items SET status = 'reviewed'").run();
  environment.FAKE_CODEX_QUOTA = '1';
  const result = runCLI('generate-outreach');
  expect(result.status).toBe(1);
  expect(db.prepare('SELECT status FROM queue_items').pluck().get()).toBe('reviewed');
}, 30_000);

test('a founder quota failure retains fresh crawl evidence and retry reuses it', () => {
  const profile = JSON.parse(db.prepare('SELECT profile_json FROM queue_items').pluck().get() as string);
  profile.sources = {};
  profile.rawContent.websiteMarkdown = {};
  db.prepare('UPDATE queue_items SET profile_json = ?').run(JSON.stringify(profile));
  const shim = path.join(directory, 'crawl-fixture.cjs');
  writeFileSync(shim, [
    'global.fetch = async (url) => {',
    ' if (process.env.NO_CRAWL_EXPECTED) throw new Error("Unexpected repeated crawl");',
    ' if (!String(url).startsWith("https://api.firecrawl.dev/")) throw new Error("Unexpected request");',
    ' const markdown = "Alice Example is the co-founder and CTO. We use Solidity for cross-chain settlement.";',
    ' const page = {markdown, metadata:{sourceURL:"https://fixture.example",statusCode:200}};',
    ' const body = String(url).endsWith("/v1/crawl") ? {id:"fixture-crawl"}',
    '   : String(url).includes("/v1/crawl/") ? {status:"completed",data:[page]}',
    '   : {success:true,data:page};',
    ' return new Response(JSON.stringify(body),{status:200});',
    '};',
  ].join('\n'));
  environment.NODE_OPTIONS = '--require=' + shim;
  environment.FIRECRAWL_API_KEY = 'fixture-key';
  environment.FAKE_CODEX_QUOTA = '1';
  const failed = runCLI('enrich-pending');
  expect(failed.status).toBe(1);
  const row = db.prepare('SELECT status, profile_json FROM queue_items').get() as {
    status: string; profile_json: string;
  };
  expect(row.status).toBe('pending');
  expect(JSON.parse(row.profile_json).sources.websiteCrawl.lastFetched).toBeTruthy();
  expect(Object.values(JSON.parse(row.profile_json).rawContent.websiteMarkdown).join(' '))
    .toContain('Alice Example');
  delete environment.FAKE_CODEX_QUOTA;
  environment.NO_CRAWL_EXPECTED = '1';
  const retry = runCLI('enrich-pending');
  expect({ status: retry.status, stderr: retry.stderr }).toEqual({ status: 0, stderr: '' });
  expect(db.prepare('SELECT status FROM queue_items').pluck().get()).toBe('reviewed');
}, 30_000);

test('two normal generation CLIs selecting the same lead call the model once and retain their exports', async () => {
  const profile = JSON.parse(db.prepare('SELECT profile_json FROM queue_items').pluck().get() as string);
  profile.team.founders = [{ name: 'Alice Example', role: 'co-founder and CTO' }];
  db.prepare("UPDATE queue_items SET status = 'reviewed', profile_json = ?").run(JSON.stringify(profile));
  const barrier = path.join(directory, 'barrier.cjs');
  writeFileSync(barrier, [
    'const fs = require("node:fs");',
    'const SystemDate = Date;',
    'global.Date = class extends SystemDate {',
    ' constructor(...args) { super(...(args.length ? args : [process.env.FIXED_EXPORT_DATE])); }',
    '};',
    'const Database = require(' + JSON.stringify(require.resolve('better-sqlite3')) + ');',
    'const original = Database.prototype.prepare;',
    'Database.prototype.prepare = function(sql,...args) {',
    ' const stmt = original.call(this,sql,...args);',
    ' if (sql.includes("FROM queue_items WHERE status = \'reviewed\'")) {',
    '  const all = stmt.all;',
    '  stmt.all = function(...params) {',
    '   const result = all.apply(this,params);',
    '   const directory = process.env.BARRIER_DIR;',
    '   fs.writeFileSync(directory+"/selected-"+process.pid,"");',
    '   const deadline = Date.now()+10000;',
    '   while (fs.readdirSync(directory).filter(name=>name.startsWith("selected-")).length<2) {',
    '    if (Date.now()>deadline) throw new Error("CLI selection barrier timed out");',
    '    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,20);',
    '   }',
    '   return result;',
    '  };',
    ' }',
    ' return stmt;',
    '};',
  ].join('\n'));
  environment.NODE_OPTIONS = '--require=' + barrier;
  environment.BARRIER_DIR = directory;
  // Both workers export at the same timestamp, exercising filename collisions.
  environment.FIXED_EXPORT_DATE = new Date().toISOString();
  environment.MODEL_TRACE = path.join(directory, 'model-calls.txt');
  const run = () => new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(process.execPath, [
      '-r', require.resolve('ts-node/register'), path.join(root, 'src/cli/generate-outreach.ts'),
    ], { cwd: directory, env: environment, timeout: 25_000 });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (data: Buffer) => { stdout += data.toString(); });
    child.stderr.on('data', (data: Buffer) => { stderr += data.toString(); });
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
  const results = await Promise.all([run(), run()]);
  expect(results.map(({ status, stderr }) => ({ status, stderr })))
    .toEqual([{ status: 0, stderr: '' }, { status: 0, stderr: '' }]);
  expect(results.some((result) => result.stdout.includes('claimed elsewhere or superseded'))).toBe(true);
  expect(readFileSync(environment.MODEL_TRACE!, 'utf8')).toBe('generate\n');
  expect(db.prepare('SELECT count(*) FROM agent_runs').pluck().get()).toBe(1);
  expect(db.prepare('SELECT status, agent_run_token FROM queue_items').get())
    .toEqual({ status: 'drafted', agent_run_token: null });
  const exports = path.join(directory, 'data/exports');
  const files = readdirSync(exports).filter((file) => file.endsWith('.md'));
  expect(files).toHaveLength(2);
  expect(files.some((file) => readFileSync(path.join(exports, file), 'utf8').includes('Your docs describe Solidity.')))
    .toBe(true);
}, 30_000);
