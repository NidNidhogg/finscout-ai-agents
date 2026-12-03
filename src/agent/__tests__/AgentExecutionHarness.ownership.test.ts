import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  AgentExecutionHarness, QueueItemUnavailableError, RunOwnershipLostError,
} from '../AgentExecutionHarness';
import { CodexClient, CodexError } from '../../services/CodexClient';
import { openReviewDatabase } from '../../review-queue/database';
import { makeProfile } from '../../review-queue/__fixtures__/factories';

const context = { sourceAngle: 'fixture', hypothesis: 'settlement risk', valueDrop: 'architecture review' };
let directory: string;
let db: Database.Database;
let second: Database.Database;
let id: string;
let generate: jest.SpiedFunction<CodexClient['generate']>;

function response(subject: string) {
  return {
    value: { text: 'SUBJECT: ' + subject + '\n\nGreetings,\n\nOne. Two. Three. Four?\n\nBaron', toolCalls: [] },
    inputTokens: 100, outputTokens: 20,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((success, failure) => { resolve = success; reject = failure; });
  return { promise, resolve, reject };
}

function harness(connection = db) {
  return new AgentExecutionHarness({ db: connection, provider: 'codex' });
}

function expire() {
  db.prepare('UPDATE queue_items SET agent_heartbeat_at = ? WHERE id = ?')
    .run(new Date(Date.now() - 20 * 60 * 1000).toISOString(), id);
}

beforeEach(() => {
  directory = mkdtempSync(path.join(os.tmpdir(), 'finscout-ownership-'));
  const filename = path.join(directory, 'queue.db');
  db = openReviewDatabase(filename);
  second = openReviewDatabase(filename);
  const profile = makeProfile();
  id = profile.id;
  db.prepare("INSERT INTO queue_items (id,profile_json,status,enqueued_at) VALUES (?,?,'reviewed',?)")
    .run(id, JSON.stringify(profile), new Date().toISOString());
  generate = jest.spyOn(CodexClient.prototype, 'generate');
});

afterEach(() => {
  jest.restoreAllMocks();
  db.close();
  second.close();
  rmSync(directory, { recursive: true, force: true });
});

test('only one connection claims a lead and calls the model', async () => {
  const pending = deferred<ReturnType<typeof response>>();
  generate.mockReturnValue(pending.promise);
  const first = harness();
  const winner = first.run(id, context);
  const competitor = harness(second);
  await expect(competitor.run(id, context)).rejects.toBeInstanceOf(QueueItemUnavailableError);
  expect(generate).toHaveBeenCalledTimes(1);
  expect(db.prepare('SELECT count(*) FROM agent_runs').pluck().get()).toBe(1);
  pending.resolve(response('winning draft'));
  await winner;
  expect(db.prepare('SELECT status, agent_run_token FROM queue_items').get())
    .toEqual({ status: 'drafted', agent_run_token: null });
});

test.each(['pending', 'drafted', 'sent', 'discarded', 'needs_retry'])(
  'does not claim a lead in the %s state', async (status) => {
    db.prepare('UPDATE queue_items SET status = ?').run(status);
    await expect(harness().run(id, context)).rejects.toBeInstanceOf(QueueItemUnavailableError);
    expect(generate).not.toHaveBeenCalled();
    expect(db.prepare('SELECT status FROM queue_items').pluck().get()).toBe(status);
  },
);

test('rolls back the claim if the agent-run insert fails', async () => {
  db.exec("CREATE TRIGGER reject_run BEFORE INSERT ON agent_runs BEGIN SELECT RAISE(ABORT,'insert failed'); END");
  await expect(harness().run(id, context)).rejects.toMatchObject({
    message: 'insert failed', code: 'SQLITE_CONSTRAINT_TRIGGER',
  });
  expect(db.prepare('SELECT status,agent_run_id,agent_run_token FROM queue_items').get())
    .toEqual({ status: 'reviewed', agent_run_id: null, agent_run_token: null });
  expect(generate).not.toHaveBeenCalled();
});

test.each(['success', 'failure'])('a late %s after recovery cannot change the newer draft', async (outcome) => {
  const pending = deferred<ReturnType<typeof response>>();
  generate.mockReturnValueOnce(pending.promise).mockResolvedValueOnce(response('new draft'));
  const old = harness().run(id, context).catch((error: unknown) => error);
  const oldId = db.prepare('SELECT id FROM agent_runs').pluck().get();
  expire();
  const current = harness(second);
  await current.run(id, context);
  const completed = db.prepare('SELECT * FROM queue_items').get();
  const oldRun = db.prepare('SELECT * FROM agent_runs WHERE id = ?').get(oldId);
  if (outcome === 'success') pending.resolve(response('late draft'));
  else pending.reject(new CodexError('late quota error'));
  expect(await old).toBeInstanceOf(RunOwnershipLostError);
  expect(db.prepare('SELECT * FROM queue_items').get()).toEqual(completed);
  expect(db.prepare('SELECT * FROM agent_runs WHERE id = ?').get(oldId)).toEqual(oldRun);
  expect(db.prepare("SELECT draft_subject FROM agent_runs WHERE status = 'completed'").pluck().get())
    .toBe('new draft');
});

test('resuming rotates ownership even when it uses the same agent-run ID', async () => {
  const oldResponse = deferred<ReturnType<typeof response>>();
  const resumedResponse = deferred<ReturnType<typeof response>>();
  generate.mockReturnValueOnce(oldResponse.promise).mockReturnValueOnce(resumedResponse.promise);
  const old = harness().run(id, context).catch((error: unknown) => error);
  const previous = db.prepare('SELECT agent_run_id, agent_run_token FROM queue_items').get() as {
    agent_run_id: string; agent_run_token: string;
  };
  db.prepare('UPDATE agent_runs SET input_tokens = 250, output_tokens = 50, usage_json = NULL').run();
  expire();
  const next = harness(second);
  const resumed = next.resumeIfIncomplete(id);
  const active = db.prepare('SELECT agent_run_id, agent_run_token FROM queue_items').get() as {
    agent_run_id: string; agent_run_token: string;
  };
  expect(active.agent_run_id).toBe(previous.agent_run_id);
  expect(active.agent_run_token).not.toBe(previous.agent_run_token);
  const busy = await harness().resumeIfIncomplete(id);
  expect(busy?.status).toBe('running');
  expect(generate).toHaveBeenCalledTimes(2);
  resumedResponse.resolve(response('resumed draft'));
  expect(await resumed).toMatchObject({
    draftSubject: 'resumed draft', inputTokens: 350, outputTokens: 70,
  });
  const completed = db.prepare('SELECT * FROM agent_runs').get();
  oldResponse.reject(new CodexError('old worker failed'));
  expect(await old).toBeInstanceOf(RunOwnershipLostError);
  expect(db.prepare('SELECT * FROM agent_runs').get()).toEqual(completed);
  expect(db.prepare('SELECT status FROM queue_items').pluck().get()).toBe('drafted');
});

test('a late error cannot release a replacement worker while its model request is pending', async () => {
  const firstResponse = deferred<ReturnType<typeof response>>();
  const secondResponse = deferred<ReturnType<typeof response>>();
  generate.mockReturnValueOnce(firstResponse.promise).mockReturnValueOnce(secondResponse.promise);
  const old = harness().run(id, context).catch((error: unknown) => error);
  expire();
  const replacement = harness(second).run(id, context);
  const owned = db.prepare('SELECT * FROM queue_items').get();
  firstResponse.reject(new CodexError('late authentication error'));
  expect(await old).toBeInstanceOf(RunOwnershipLostError);
  expect(db.prepare('SELECT * FROM queue_items').get()).toEqual(owned);
  await expect(harness().run(id, context)).rejects.toBeInstanceOf(QueueItemUnavailableError);
  secondResponse.resolve(response('replacement draft'));
  expect((await replacement).draftSubject).toBe('replacement draft');
});

test('fresh activity keeps a long-running job owned despite an old start time', async () => {
  const pending = deferred<ReturnType<typeof response>>();
  generate.mockReturnValue(pending.promise);
  const active = harness().run(id, context);
  db.prepare('UPDATE agent_runs SET started_at = ?')
    .run(new Date(Date.now() - 20 * 60 * 1000).toISOString());
  const competitor = harness(second);
  expect(db.prepare('SELECT status FROM queue_items').pluck().get()).toBe('agent-running');
  await expect(competitor.run(id, context)).rejects.toBeInstanceOf(QueueItemUnavailableError);
  pending.resolve(response('long run'));
  await active;
});
