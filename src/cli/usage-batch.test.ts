import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { openReviewDatabase } from '../review-queue/database';
import { makeProfile } from '../review-queue/__fixtures__/factories';

const root = path.resolve(__dirname, '../..');
const draft = 'SUBJECT: settlement risk\n\nGreetings,\nYour docs describe settlement. Settlement may drift. iDECP can review it. Would a review help?\nBaron';

describe.each(['fresh', 'resumed'])('%s batch', (attempt) => {
  test.each(['schema', 'json', 'empty', 'quota', 'authentication', 'configuration', 'missing-file'])(
    '%s failures retain usage and apply the correct batch policy', (mode) => {
      const directory = mkdtempSync(path.join(os.tmpdir(), 'finscout-usage-batch-'));
      const filename = path.join(directory, 'queue.db');
      const db = openReviewDatabase(filename);
      const profiles = [makeProfile(), makeProfile()];
      for (const profile of profiles) {
        db.prepare("INSERT INTO queue_items(id,profile_json,status,enqueued_at) VALUES (?,?,'reviewed',?)")
          .run(profile.id, JSON.stringify(profile), new Date().toISOString());
      }
      const oldRunId = randomUUID();
      if (attempt === 'resumed') {
        db.prepare(`INSERT INTO agent_runs(id,queue_item_id,status,model,started_at,completed_at,history_json,
          input_tokens,output_tokens,provider,billing_source,cost_usd_known)
          VALUES (?,?,'failed','codex-default',?,? ,?,100,20,'codex','chatgpt_subscription',0)`)
          .run(oldRunId, profiles[0]!.id, new Date().toISOString(), new Date().toISOString(),
            JSON.stringify([{ role: 'user', parts: [{ text: 'Synthetic saved checkpoint' }] }]));
        db.prepare('UPDATE queue_items SET agent_run_id=? WHERE id=?').run(oldRunId, profiles[0]!.id);
      }
      const command = path.join(directory, 'fixture-codex');
      const counter = path.join(directory, 'calls');
      const deny = path.join(directory, 'deny-network.cjs');
      writeFileSync(deny, `globalThis.fetch=async()=>{throw Error('Network disabled in fixture');};
require('node:net').Socket.prototype.connect=function(){throw Error('Network disabled in fixture');};`);
      writeFileSync(command, [
        '#!/usr/bin/env node',
        'const fs=require("node:fs"),args=process.argv.slice(2);',
        'if(args[0]==="login"){console.log("Logged in using ChatGPT");process.exit(0);}',
        'fs.readFileSync(0,"utf8");',
        'const counter=' + JSON.stringify(counter) + ',mode=' + JSON.stringify(mode) + ';',
        'const count=fs.existsSync(counter)?Number(fs.readFileSync(counter,"utf8"))+1:1;fs.writeFileSync(counter,String(count));',
        'if(count===1&&["quota","authentication","configuration"].includes(mode)){',
        ' console.error(mode==="quota"?"429 quota exhausted":mode==="authentication"?"401 unauthorized":"Unknown configured model");process.exit(1);}',
        'const value=count===1&&mode==="schema"?{malformed:true}:{text:count===1&&mode==="empty"?"":' + JSON.stringify(draft) + ',toolCalls:[]};',
        'if(!(count===1&&mode==="missing-file"))fs.writeFileSync(args[args.indexOf("--output-last-message")+1],count===1&&mode==="json"?"invalid json":JSON.stringify(value));',
        'console.log(JSON.stringify({type:"turn.completed",usage:{input_tokens:count===1?11:30,output_tokens:count===1?2:7}}));',
      ].join('\n'), { mode: 0o755 });
      const environment = { ...process.env, OUTREACH_PROVIDER: 'codex', CODEX_MODEL: 'codex-default',
        CODEX_BIN: command, REVIEW_DB_PATH: filename, GEMINI_API_KEY: '', FIRECRAWL_API_KEY: '', X_BEARER_TOKEN: '',
        TS_NODE_PROJECT: path.join(root, 'tsconfig.json'), TS_NODE_TRANSPILE_ONLY: '1',
        NODE_OPTIONS: [process.env.NODE_OPTIONS, '--require=' + deny].filter(Boolean).join(' '),
      };
      try {
        const result = spawnSync(process.execPath, ['-r', require.resolve('ts-node/register'), path.join(root, 'src/cli/generate-outreach.ts')],
          { cwd: directory, env: environment, encoding: 'utf8', timeout: 20_000 });
        expect({ status: result.status, stderr: result.stderr }).toEqual({ status: 1, stderr: '' });
        const localFailure = ['schema', 'json', 'empty'].includes(mode);
        const reportedUsage = localFailure || mode === 'missing-file';
        expect(existsSync(counter)).toBe(true);
        expect(Number(readFileSync(counter, 'utf8'))).toBe(localFailure ? 2 : 1);
        expect(db.prepare('SELECT status FROM queue_items WHERE id=?').pluck().get(profiles[1]!.id))
          .toBe(localFailure ? 'drafted' : 'reviewed');
        expect(db.prepare('SELECT status FROM queue_items WHERE id=?').pluck().get(profiles[0]!.id)).toBe('reviewed');
        const first = db.prepare('SELECT id,input_tokens,output_tokens FROM agent_runs WHERE queue_item_id=?').get(profiles[0]!.id);
        expect(first).toMatchObject({ input_tokens: (attempt === 'resumed' ? 100 : 0) + (reportedUsage ? 11 : 0),
          output_tokens: (attempt === 'resumed' ? 20 : 0) + (reportedUsage ? 2 : 0) });
        if (attempt === 'resumed') expect(first).toMatchObject({ id: oldRunId });
        expect(result.stdout).not.toContain('Simulating sending email');
      } finally {
        db.close();
        rmSync(directory, { recursive: true, force: true });
      }
    }, 30_000,
  );
});
