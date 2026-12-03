import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openReviewDatabase } from '../review-queue/database';
import { makeProfile } from '../review-queue/__fixtures__/factories';

const root = path.resolve(__dirname, '../..');

test('normal generation and stats CLIs retain failed usage and resume the same run without double counting', () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'finscout-usage-cli-'));
  const filename = path.join(directory, 'queue.db');
  const db = openReviewDatabase(filename);
  const command = path.join(directory, 'fixture-codex');
  const counter = path.join(directory, 'calls');
  writeFileSync(command, [
    '#!/usr/bin/env node',
    'const fs=require("node:fs");',
    'const args=process.argv.slice(2);',
    'if(args[0]==="login"){console.log("Logged in using ChatGPT");process.exit(0);}',
    'fs.readFileSync(0,"utf8");',
    'const file=' + JSON.stringify(counter) + ';',
    'const count=fs.existsSync(file)?Number(fs.readFileSync(file,"utf8"))+1:1;fs.writeFileSync(file,String(count));',
    'if(count===2){console.error("429 quota exceeded (fixture)");process.exit(1);}',
    'const value=count===1?{text:"",toolCalls:[{name:"search_x_tweets",query:"fixture",url:null,maxResults:5}]}',
    ': {text:"SUBJECT: settlement risk\\n\\nGreetings,\\nYour docs describe settlement. Settlement may drift. iDECP can review it. Would a review help?\\nBaron",toolCalls:[]};',
    'fs.writeFileSync(args[args.indexOf("--output-last-message")+1],JSON.stringify(value));',
    'console.log(JSON.stringify({type:"turn.completed",usage:{input_tokens:count===1?100:30,output_tokens:count===1?20:7}}));',
  ].join('\n'), { mode: 0o755 });
  const profile = makeProfile({ company: { name: 'Usage Fixture', normalizedName: 'usage fixture', websiteUrl: 'https://fixture.example' } });
  db.prepare("INSERT INTO queue_items(id,profile_json,status,enqueued_at) VALUES (?,?,'reviewed',?)")
    .run(profile.id, JSON.stringify(profile), new Date().toISOString());
  const environment = { ...process.env, OUTREACH_PROVIDER: 'codex', CODEX_BIN: command, REVIEW_DB_PATH: filename,
    GEMINI_API_KEY: '', FIRECRAWL_API_KEY: '', X_BEARER_TOKEN: '',
    TS_NODE_PROJECT: path.join(root, 'tsconfig.json'), TS_NODE_TRANSPILE_ONLY: '1' };
  const run = (name: string) => spawnSync(process.execPath, ['-r', require.resolve('ts-node/register'), path.join(root, 'src/cli', name+'.ts')],
    { cwd: directory, env: environment, encoding: 'utf8', timeout: 20_000 });
  try {
    const first = run('generate-outreach');
    expect(first.status).toBe(1);
    expect(first.stdout).toContain('100 input + 20 output');
    expect(first.stdout).toContain('recorded responses: 1');
    expect(first.stdout).toContain('Known API cost estimate: unknown');
    const runId = db.prepare('SELECT id FROM agent_runs').pluck().get();
    expect(db.prepare('SELECT status,input_tokens,output_tokens FROM agent_runs').get())
      .toEqual({ status: 'failed', input_tokens: 100, output_tokens: 20 });
    const before = run('review-stats');
    expect(before.status).toBe(0);
    expect(before.stdout).toContain('100 input + 20 output');
    const second = run('generate-outreach');
    expect({ status: second.status, stderr: second.stderr }).toEqual({ status: 0, stderr: '' });
    expect(second.stdout).toContain('130 input + 27 output');
    expect(second.stdout).toContain('Runs: 1; recorded responses: 2');
    expect(db.prepare('SELECT id,status,input_tokens,output_tokens,cost_usd_known FROM agent_runs').get())
      .toEqual({ id: runId, status: 'completed', input_tokens: 130, output_tokens: 27, cost_usd_known: 0 });
    expect(db.prepare('SELECT status FROM queue_items').pluck().get()).toBe('drafted');
    const after = run('review-stats');
    expect(after.status).toBe(0);
    expect(after.stdout).toContain('130 input + 27 output');
    const repeated = run('generate-outreach');
    expect(repeated.status).toBe(0);
    expect(repeated.stdout).toContain('130 input + 27 output');
    expect(readFileSync(counter, 'utf8')).toBe('3');
    expect([first, second, before, after, repeated].map(result => result.stdout).join('\n'))
      .not.toContain('Simulating sending email');
  } finally {
    db.close();
    rmSync(directory, { recursive: true, force: true });
  }
}, 60_000);
