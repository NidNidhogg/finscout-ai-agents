import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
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
