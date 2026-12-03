import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openReviewDatabase } from '../review-queue/database';
import { makeProfile } from '../review-queue/__fixtures__/factories';

test('normal stats CLI reports mixed legacy and checkpoint usage with large histories in a 128 MiB heap', () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'finscout-usage-memory-'));
  const filename = path.join(directory, 'queue.db');
  const db = openReviewDatabase(filename);
  const root = path.resolve(__dirname, '../..');
  try {
    const profile = makeProfile();
    db.prepare("INSERT INTO queue_items(id,profile_json,status,enqueued_at) VALUES (?,?,'drafted',?)")
      .run(profile.id, JSON.stringify(profile), new Date().toISOString());
    const history = JSON.stringify([{ role: 'user', parts: [{ text: 'x'.repeat(256 * 1024) }] }]);
    const insert = db.prepare(`INSERT INTO agent_runs(id,queue_item_id,status,model,started_at,history_json,
      input_tokens,output_tokens,cost_usd,cost_usd_known,usage_json) VALUES (?,?,?,?,?,?,?,?,?,?,?)`);
    db.transaction(() => {
      for (let index = 0; index < 512; index++) {
        const legacy = index % 2 === 0;
        insert.run('run-' + index, profile.id, legacy ? 'completed' : 'failed', 'gemini-2.5-flash', new Date().toISOString(), history,
          legacy ? 10 : 30, legacy ? 2 : 7, legacy ? 0.000008 : 0, legacy ? 1 : 0,
          legacy ? null : JSON.stringify({ inputTokens: 30, outputTokens: 7, costUsd: null, responses: 2,
            missingInput: 0, missingOutput: 1, missingCost: 2, legacy: false }));
      }
    })();
    const deny = path.join(directory, 'deny-network.cjs');
    writeFileSync(deny, `globalThis.fetch=async()=>{throw Error('Network disabled in fixture');};
require('node:net').Socket.prototype.connect=function(){throw Error('Network disabled in fixture');};`);
    const result = spawnSync(process.execPath, ['--max-old-space-size=128', '-r', require.resolve('ts-node/register'),
      path.join(root, 'src/cli/review-stats.ts')], {
      cwd: directory, encoding: 'utf8', timeout: 20_000,
      env: { ...process.env, REVIEW_DB_PATH: filename, TS_NODE_TRANSPILE_ONLY: '1', TS_NODE_PROJECT: path.join(root, 'tsconfig.json'),
        NODE_OPTIONS: [process.env.NODE_OPTIONS, '--require=' + deny].filter(Boolean).join(' ') },
    });
    expect({ status: result.status, stderr: result.stderr }).toEqual({ status: 0, stderr: '' });
    expect(result.stdout).toContain('Runs: 512; recorded responses: 512; legacy aggregates: 256');
    expect(result.stdout).toContain('10240 input + 2304 output');
    expect(result.stdout).toContain('Known API cost estimate: $0.00204800');
    expect(result.stdout).toContain('input=0, output=256, cost=512');
    expect(result.stdout).toContain('completed=256');
    expect(result.stdout).toContain('failed=256');
  } finally {
    db.close();
    rmSync(directory, { recursive: true, force: true });
  }
}, 30_000);
