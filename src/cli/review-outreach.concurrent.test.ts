import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { openReviewDatabase } from '../review-queue/database';
import { makeProfile } from '../review-queue/__fixtures__/factories';
import { lintDraft } from '../services/draft-linter';

const project = path.resolve(__dirname, '../..');
const subject = 'settlement risk';
const clean = 'Greetings,\nYour docs describe settlement. Settlement may drift. iDECP can review the architecture. Would a short review help?\nBaron';
const firstBody = clean.replace('Your docs', 'Your [Name] docs');
interface Job {
  child: ChildProcess;
  done: Promise<{ code: number | null; output: string }>;
  output: () => string;
}
async function waitFor(predicate: () => boolean, jobs: Job[]): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (!predicate()) {
    if (Date.now() > deadline || jobs.some(job => job.child.exitCode !== null)) {
      throw new Error('Editor barrier was not reached: ' + jobs.map(job => job.output()).join('\n'));
    }
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}
async function completed(job: Job): Promise<{ code: number | null; output: string }> {
  let timer: ReturnType<typeof setTimeout>;
  try {
    return await Promise.race([
      job.done,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('CLI did not exit: ' + job.output())), 20_000);
      }),
    ]);
  } finally {
    clearTimeout(timer!);
  }
}

test('two overlapping review CLIs keep separate editor files and preserve the first saved edit', async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'finscout-review-concurrent-'));
  const bin = path.join(directory, 'bin');
  const drafts = path.join(directory, 'drafts');
  mkdirSync(bin);
  mkdirSync(drafts);
  const dbPath = path.join(directory, 'queue.db');
  const db = openReviewDatabase(dbPath);
  const profile = makeProfile();
  const runId = randomUUID();
  db.prepare("INSERT INTO queue_items (id,profile_json,status,enqueued_at,draft_score,draft_violations_json) VALUES (?,?,'drafted',?,1,'[]')")
    .run(profile.id, JSON.stringify(profile), new Date().toISOString());
  db.prepare("INSERT INTO agent_runs (id,queue_item_id,status,model,started_at,completed_at,draft_subject,draft_body) VALUES (?,?,'completed','fixture',?,?,?,?)")
    .run(runId, profile.id, new Date().toISOString(), new Date().toISOString(), subject, clean);
  const preload = path.join(directory, 'prompts.cjs');
  writeFileSync(preload, [
    'const id = ' + JSON.stringify(require.resolve('enquirer')) + ';',
    'require(id); let calls=0;',
    'require.cache[id].exports={prompt:async()=>({action:calls++ ? "skip":"edit"})};',
  ].join('\n'));
  writeFileSync(path.join(bin, 'code'), [
    '#!/usr/bin/env node',
    'const fs=require("node:fs"),path=require("node:path");',
    'const name=process.env.REVIEW_TEST_SESSION,root=process.env.REVIEW_TEST_ROOT;',
    'const file=process.argv[process.argv.length-1];',
    'const content=name==="first" ? ' + JSON.stringify('SUBJECT: first edit\n\n' + firstBody) + ' : ' + JSON.stringify('SUBJECT: second edit\n\n' + clean) + ';',
    'fs.writeFileSync(file,content);',
    'fs.writeFileSync(path.join(root,name+".ready"),JSON.stringify({file,content,pid:process.pid}));',
    'const timer=setInterval(()=>{if(fs.existsSync(path.join(root,name+".release"))){clearInterval(timer);process.exit(0);}},20);',
  ].join('\n'), { mode: 0o755 });
  const jobs: Job[] = [];
  function start(name: string): Job {
    const child = spawn('npm', ['run', 'review'], {
      cwd: project, detached: true,
      env: { ...process.env, CI: 'true', REVIEW_DB_PATH: dbPath, TMPDIR: drafts,
        REVIEW_TEST_ROOT: directory, REVIEW_TEST_SESSION: name,
        PATH: bin + path.delimiter + process.env.PATH,
        NODE_OPTIONS: [process.env.NODE_OPTIONS, '--require=' + preload].filter(Boolean).join(' '),
      }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout!.setEncoding('utf8').on('data', chunk => { output += chunk; });
    child.stderr!.setEncoding('utf8').on('data', chunk => { output += chunk; });
    const done = new Promise<{ code: number | null; output: string }>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', code => resolve({ code, output }));
    });
    const job = { child, done, output: () => output };
    jobs.push(job);
    return job;
  }
  try {
    const first = start('first');
    await waitFor(() => existsSync(path.join(directory, 'first.ready')), jobs);
    const second = start('second');
    await waitFor(() => existsSync(path.join(directory, 'second.ready')), jobs);
    const firstEditor = JSON.parse(readFileSync(path.join(directory, 'first.ready'), 'utf8')) as { file: string };
    const secondEditor = JSON.parse(readFileSync(path.join(directory, 'second.ready'), 'utf8')) as { file: string; content: string };
    expect(first.child.exitCode).toBeNull();
    expect(second.child.exitCode).toBeNull();
    expect(firstEditor.file).not.toBe(secondEditor.file);
    writeFileSync(path.join(directory, 'first.release'), '');
    expect((await completed(first)).code).toBe(0);
    expect(existsSync(firstEditor.file)).toBe(false);
    expect(existsSync(path.dirname(firstEditor.file))).toBe(false);
    expect(second.child.exitCode).toBeNull();
    expect(readFileSync(secondEditor.file, 'utf8')).toBe(secondEditor.content);
    const saved = db.prepare('SELECT draft_subject, draft_body FROM agent_runs WHERE id=?').get(runId);
    const expectedLint = lintDraft({ subject: 'first edit', body: firstBody }, profile);
    expect(saved).toEqual({ draft_subject: 'first edit', draft_body: firstBody });
    expect(db.prepare('SELECT draft_score,draft_violations_json FROM queue_items').get())
      .toEqual({ draft_score: expectedLint.score, draft_violations_json: JSON.stringify(expectedLint.violations) });
    writeFileSync(path.join(directory, 'second.release'), '');
    const result = await completed(second);
    expect(result.code).toBe(0);
    expect(result.output).toContain('Edits were not saved');
    expect(result.output).not.toContain('Fatal:');
    expect(jobs.map(job => job.output()).join('\n')).not.toContain('Simulating sending email');
    expect(db.prepare('SELECT draft_subject, draft_body FROM agent_runs WHERE id=?').get(runId)).toEqual(saved);
    expect(db.prepare('SELECT draft_score,draft_violations_json FROM queue_items').get())
      .toEqual({ draft_score: expectedLint.score, draft_violations_json: JSON.stringify(expectedLint.violations) });
    expect(existsSync(secondEditor.file)).toBe(false);
    expect(existsSync(path.dirname(secondEditor.file))).toBe(false);
  } finally {
    for (const job of jobs) {
      if (job.child.exitCode === null && job.child.pid) {
        try { process.kill(-job.child.pid, 'SIGTERM'); } catch { /* already stopped */ }
      }
    }
    await Promise.allSettled(jobs.map(job => job.done));
    db.close();
    rmSync(directory, { recursive: true, force: true });
  }
}, 60_000);
