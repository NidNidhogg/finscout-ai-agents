import Database from 'better-sqlite3';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { initializeReviewDatabase, openReviewDatabase } from './database';
import { makeProfile } from './__fixtures__/factories';

let directory: string;
let filename: string;
const root = path.resolve(__dirname, '../..');
const environment = { ...process.env, TS_NODE_TRANSPILE_ONLY: '1', TS_NODE_PROJECT: path.join(root, 'tsconfig.json') };

beforeEach(() => {
  directory = mkdtempSync(path.join(os.tmpdir(), 'finscout-migration-'));
  filename = path.join(directory, 'queue.db');
});
afterEach(() => { rmSync(directory, { recursive: true, force: true }); });

function legacyDatabase(): string {
  const db = new Database(filename);
  db.exec(
    'CREATE TABLE queue_items (id TEXT PRIMARY KEY, profile_json TEXT NOT NULL, status TEXT NOT NULL, ' +
    'enqueued_at TEXT NOT NULL, reviewed_at TEXT, annotation_json TEXT);' +
    'CREATE TABLE agent_runs (id TEXT PRIMARY KEY, queue_item_id TEXT NOT NULL, status TEXT NOT NULL, ' +
    'model TEXT NOT NULL, started_at TEXT NOT NULL, completed_at TEXT, iteration_count INTEGER NOT NULL DEFAULT 0, ' +
    'history_json TEXT NOT NULL DEFAULT \'[]\', draft_subject TEXT, draft_body TEXT, error_message TEXT);',
  );
  const profile = makeProfile();
  db.prepare('INSERT INTO queue_items (id, profile_json, status, enqueued_at) VALUES (?, ?, ?, ?)')
    .run(profile.id, JSON.stringify(profile), 'drafted', profile.enrichedAt);
  db.prepare('INSERT INTO agent_runs (id, queue_item_id, status, model, started_at, draft_subject, draft_body) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run('legacy-run', profile.id, 'completed', 'gemini-2.5-flash', profile.enrichedAt,
      'Original draft subject', 'Original draft body');
  db.close();
  return profile.id;
}

test('creates the full schema and nested parent path for a fresh queue', () => {
  const db = openReviewDatabase(path.join(directory, 'new', 'nested', 'queue.db'));
  try {
    expect(db.pragma('user_version', { simple: true })).toBe(3);
    expect(db.prepare('SELECT draft_score, draft_violations_json FROM queue_items').all()).toEqual([]);
    expect(db.prepare('SELECT provider, billing_source, cost_usd_known FROM agent_runs').all()).toEqual([]);
  } finally { db.close(); }
});

test('upgrades a previous schema, preserves draft text, and is idempotent', () => {
  const id = legacyDatabase();
  for (let iteration = 0; iteration < 2; iteration++) {
    const db = openReviewDatabase(filename);
    try {
      expect(db.prepare('SELECT status, draft_score FROM queue_items WHERE id = ?').get(id))
        .toEqual({ status: 'drafted', draft_score: null });
      expect(db.prepare('SELECT agent_run_id,agent_run_token FROM queue_items WHERE id = ?').get(id))
        .toEqual({ agent_run_id: 'legacy-run', agent_run_token: null });
      expect(db.prepare('SELECT draft_subject, draft_body, provider, billing_source, cost_usd_known, input_tokens FROM agent_runs').get())
        .toEqual({
          draft_subject: 'Original draft subject', draft_body: 'Original draft body',
          provider: 'gemini', billing_source: 'api', cost_usd_known: 1, input_tokens: 0,
        });
    } finally { db.close(); }
  }
  const readonly = openReviewDatabase(filename, { readonly: true });
  try { expect(readonly.readonly).toBe(true); } finally { readonly.close(); }
});

test('migrates schema 1 with an unfinished run and retains its checkpoint', () => {
  legacyDatabase();
  const old = new Database(filename);
  const started = new Date().toISOString();
  old.pragma('user_version = 1');
  old.prepare("UPDATE queue_items SET status = 'agent-running'").run();
  old.prepare("UPDATE agent_runs SET status = 'running', started_at = ?, history_json = ?")
    .run(started, '[{"role":"user","parts":[{"text":"checkpoint"}]}]');
  old.close();
  const migrated = openReviewDatabase(filename);
  try {
    const lease = migrated.prepare('SELECT agent_run_id, agent_run_token, agent_heartbeat_at FROM queue_items').get() as {
      agent_run_id: string; agent_run_token: string; agent_heartbeat_at: string;
    };
    expect(lease.agent_run_id).toBe('legacy-run');
    expect(lease.agent_run_token).toBeTruthy();
    expect(lease.agent_heartbeat_at).toBe(started);
    expect(migrated.prepare('SELECT history_json FROM agent_runs').pluck().get()).toContain('checkpoint');
  } finally { migrated.close(); }
});

test('serializes concurrent upgrades without losing rows', async () => {
  const id = legacyDatabase();
  const code = [
    'const {openReviewDatabase} = require(process.argv[1]);',
    'const db = openReviewDatabase(process.argv[2]);',
    'db.prepare("INSERT INTO queue_items (id,profile_json,status,enqueued_at) VALUES (?, ?, ?, ?)")',
    '.run(process.argv[3], "{}", "pending", new Date().toISOString());',
    'db.close();',
  ].join('\n');
  await Promise.all([0, 1, 2].map((index) => new Promise<void>((resolve, reject) => {
    const child = spawn(process.execPath, [
      '-r', require.resolve('ts-node/register'), '-e', code,
      path.join(__dirname, 'database.ts'), filename, 'worker-' + index,
    ], { env: environment });
    let stderr = '';
    child.stderr.on('data', (data: Buffer) => { stderr += data.toString(); });
    child.on('error', reject);
    child.on('close', (status) => status === 0 ? resolve() : reject(new Error(stderr)));
  })));
  const db = openReviewDatabase(filename);
  try {
    expect(db.prepare('SELECT count(*) FROM queue_items').pluck().get()).toBe(4);
    expect(db.prepare('SELECT status FROM queue_items WHERE id = ?').pluck().get(id)).toBe('drafted');
    expect(db.pragma('user_version', { simple: true })).toBe(3);
  } finally { db.close(); }
}, 30_000);

test('schema 2 usage migration retains legacy aggregates, ownership and history on repeated opens', () => {
  legacyDatabase();
  const old = openReviewDatabase(filename);
  old.exec('ALTER TABLE agent_runs DROP COLUMN usage_json');
  old.prepare("UPDATE agent_runs SET status='failed', input_tokens=321, output_tokens=45, cost_usd=0.002, history_json=?")
    .run('[{"role":"user","parts":[{"text":"legacy checkpoint"}]}]');
  old.pragma('user_version = 2');
  const before = old.prepare('SELECT * FROM agent_runs').get();
  const queue = old.prepare('SELECT * FROM queue_items').get();
  old.close();
  for (let index = 0; index < 2; index++) {
    const migrated = openReviewDatabase(filename);
    expect(migrated.pragma('user_version', { simple: true })).toBe(3);
    expect(migrated.prepare('SELECT * FROM agent_runs').get()).toEqual({ ...(before as object), usage_json: null });
    expect(migrated.prepare('SELECT * FROM queue_items').get()).toEqual(queue);
    migrated.close();
  }
});

test('an interrupted schema 2 migration rolls back its DDL and data before retrying', () => {
  legacyDatabase();
  const db = openReviewDatabase(filename);
  try {
    db.exec('ALTER TABLE agent_runs DROP COLUMN usage_json');
    db.pragma('user_version = 2');
    const before = db.prepare('SELECT * FROM agent_runs').all();
    const columns = db.prepare('PRAGMA table_info(agent_runs)').all();
    const original = db.exec.bind(db);
    const exec = jest.spyOn(db, 'exec').mockImplementation((sql) => {
      if (sql.startsWith('CREATE INDEX')) throw new Error('synthetic migration interruption');
      return original(sql);
    });
    expect(() => initializeReviewDatabase(db)).toThrow('synthetic migration interruption');
    exec.mockRestore();
    expect(db.pragma('user_version', { simple: true })).toBe(2);
    expect(db.prepare('PRAGMA table_info(agent_runs)').all()).toEqual(columns);
    expect(db.prepare('SELECT * FROM agent_runs').all()).toEqual(before);
    initializeReviewDatabase(db);
    expect(db.pragma('user_version', { simple: true })).toBe(3);
    expect(db.prepare('SELECT * FROM agent_runs').all()).toEqual(before.map(row => ({ ...(row as object), usage_json: null })));
  } finally { db.close(); }
});

test('normal draft-review CLI opens and skips an unchanged legacy draft', () => {
  legacyDatabase();
  const shim = path.join(directory, 'skip-review.cjs');
  writeFileSync(shim, 'Object.defineProperty(require(' + JSON.stringify(require.resolve('enquirer')) + '), "prompt", {value: async () => ({ action: "skip" })});');
  const result = spawnSync(process.execPath, [
    '-r', require.resolve('ts-node/register'), '-r', shim, path.join(root, 'src/cli/review-outreach.ts'),
  ], { cwd: directory, env: { ...environment, REVIEW_DB_PATH: filename }, encoding: 'utf8', timeout: 20_000 });
  expect({ status: result.status, stderr: result.stderr }).toEqual({ status: 0, stderr: '' });
  expect(result.stdout).toContain('Original draft subject');
  expect(result.stdout).toContain('Original draft body');
  expect(result.stdout).toContain('1 skipped');
}, 25_000);

test('rejects unknown future schema versions without rewriting them', () => {
  const db = new Database(filename);
  db.pragma('user_version = 4');
  db.close();
  expect(() => openReviewDatabase(filename)).toThrow('newer FinScout');
  const unchanged = new Database(filename, { readonly: true });
  try { expect(unchanged.pragma('user_version', { simple: true })).toBe(4); }
  finally { unchanged.close(); }
});
