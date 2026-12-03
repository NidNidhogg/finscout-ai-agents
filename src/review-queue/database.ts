import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

const SCHEMA_VERSION = 3;

export function initializeReviewDatabase(db: Database.Database): void {
  if (db.readonly) return;
  db.transaction(() => {
    const version = db.pragma('user_version', { simple: true });
    if (version === SCHEMA_VERSION) return;
    if (Number(version) > SCHEMA_VERSION) {
      throw new Error('The review database requires a newer FinScout version.');
    }
    db.exec(`
      CREATE TABLE IF NOT EXISTS queue_items (
        id            TEXT PRIMARY KEY,
        profile_json  TEXT NOT NULL,
        status        TEXT NOT NULL DEFAULT 'pending',
        enqueued_at   TEXT NOT NULL,
        reviewed_at   TEXT,
        annotation_json TEXT
      )
    `);
    const queueColumns = new Set(db.prepare<[], { name: string }>(
      'PRAGMA table_info(queue_items)',
    ).all().map((column) => column.name));
    if (!queueColumns.has('draft_score')) {
      db.exec('ALTER TABLE queue_items ADD COLUMN draft_score REAL');
    }
    if (!queueColumns.has('draft_violations_json')) {
      db.exec('ALTER TABLE queue_items ADD COLUMN draft_violations_json TEXT');
    }

    db.exec(`
      CREATE TABLE IF NOT EXISTS agent_runs (
        id              TEXT PRIMARY KEY,
        queue_item_id   TEXT NOT NULL,
        status          TEXT NOT NULL DEFAULT 'running',
        model           TEXT NOT NULL,
        started_at      TEXT NOT NULL,
        completed_at    TEXT,
        iteration_count INTEGER NOT NULL DEFAULT 0,
        history_json    TEXT NOT NULL DEFAULT '[]',
        draft_subject   TEXT,
        draft_body      TEXT,
        error_message   TEXT,
        input_tokens    INTEGER NOT NULL DEFAULT 0,
        output_tokens   INTEGER NOT NULL DEFAULT 0,
        cost_usd        REAL NOT NULL DEFAULT 0,
        FOREIGN KEY (queue_item_id) REFERENCES queue_items(id)
      )
    `);

    const cols = db
      .prepare<[], { name: string }>('PRAGMA table_info(agent_runs)')
      .all()
      .map((c) => c.name);
    const colMigrations: Record<string, string> = {
      input_tokens: 'ALTER TABLE agent_runs ADD COLUMN input_tokens INTEGER NOT NULL DEFAULT 0',
      output_tokens: 'ALTER TABLE agent_runs ADD COLUMN output_tokens INTEGER NOT NULL DEFAULT 0',
      cost_usd: 'ALTER TABLE agent_runs ADD COLUMN cost_usd REAL NOT NULL DEFAULT 0',
      provider: "ALTER TABLE agent_runs ADD COLUMN provider TEXT NOT NULL DEFAULT 'gemini'",
      billing_source: "ALTER TABLE agent_runs ADD COLUMN billing_source TEXT NOT NULL DEFAULT 'api'",
      cost_usd_known: 'ALTER TABLE agent_runs ADD COLUMN cost_usd_known INTEGER NOT NULL DEFAULT 1',
      usage_json: 'ALTER TABLE agent_runs ADD COLUMN usage_json TEXT',
    };
    for (const [col, ddl] of Object.entries(colMigrations)) {
      if (!cols.includes(col)) db.exec(ddl);
    }
    db.exec('CREATE INDEX IF NOT EXISTS agent_runs_queue_item_started_at ON agent_runs(queue_item_id, started_at DESC)');
    for (const column of ['agent_run_id', 'agent_run_token', 'agent_heartbeat_at']) {
      if (!queueColumns.has(column)) db.exec('ALTER TABLE queue_items ADD COLUMN ' + column + ' TEXT');
    }
    if (Number(version) < 2) {
      db.exec(`
        UPDATE queue_items
           SET agent_run_id = (
             SELECT id FROM agent_runs WHERE queue_item_id = queue_items.id
              ORDER BY started_at DESC, rowid DESC LIMIT 1
           );
        UPDATE queue_items
           SET agent_run_token = lower(hex(randomblob(16))),
               agent_heartbeat_at = (SELECT started_at FROM agent_runs WHERE id = agent_run_id)
         WHERE status = 'agent-running' AND EXISTS (
           SELECT 1 FROM agent_runs WHERE id = agent_run_id
             AND status IN ('running', 'budget_exhausted') AND completed_at IS NULL
         );
      `);
    }
    db.pragma('user_version = ' + SCHEMA_VERSION);
  }).immediate();
}

export function openReviewDatabase(
  filename: string, options: Database.Options = {},
): Database.Database {
  if (!options.readonly && filename !== ':memory:') {
    mkdirSync(dirname(filename), { recursive: true });
  }
  const db = new Database(filename, options);
  try {
    initializeReviewDatabase(db);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
