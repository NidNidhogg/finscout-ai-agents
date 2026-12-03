import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { spawnSync } from 'child_process';
import type Database from 'better-sqlite3';
import { prompt } from 'enquirer';
import { reviewOutreach } from './review-outreach';
import { openReviewDatabase } from '../review-queue/database';
import { makeProfile, makeAnnotation } from '../review-queue/__fixtures__/factories';
import type { IMailSender } from '../services/mail-sender';

jest.mock('enquirer', () => ({ prompt: jest.fn() }));
jest.mock('child_process', () => ({ spawnSync: jest.fn() }));

const promptMock = jest.mocked(prompt);
const editorMock = jest.mocked(spawnSync);
let db: Database.Database;
let id: string;
let sender: IMailSender & { send: jest.Mock };

beforeEach(() => {
  promptMock.mockReset();
  editorMock.mockReset();
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'clear').mockImplementation(() => undefined);
  db = openReviewDatabase(':memory:');
  const profile = makeProfile();
  id = profile.id;
  db.prepare(`
    INSERT INTO queue_items (id, profile_json, annotation_json, status, enqueued_at)
    VALUES (?, ?, ?, 'drafted', ?)
  `).run(id, JSON.stringify(profile), JSON.stringify(makeAnnotation(id)), new Date().toISOString());
  sender = { send: jest.fn().mockResolvedValue(true) };
});

afterEach(() => {
  db.close();
  jest.restoreAllMocks();
});

function addRun(subject: string | null, body: string | null): string {
  const runId = randomUUID();
  db.prepare(`
    INSERT INTO agent_runs
      (id, queue_item_id, status, model, started_at, completed_at, draft_subject, draft_body)
    VALUES (?, ?, 'completed', 'fixture', ?, ?, ?, ?)
  `).run(runId, id, '2026-12-01T10:00:00.000Z', '2026-12-01T10:01:00.000Z', subject, body);
  return runId;
}

function queueStatus(): string {
  return db.prepare('SELECT status FROM queue_items WHERE id = ?').pluck().get(id) as string;
}

function choicesAt(index: number): { name: string; disabled?: boolean | string }[] {
  return (promptMock.mock.calls[index]![0] as {
    choices: { name: string; disabled?: boolean | string }[];
  }).choices;
}

function editTo(contents: string): void {
  editorMock.mockImplementation((...args: unknown[]) => {
    const editorArgs = args[1] as string[];
    writeFileSync(editorArgs[editorArgs.length - 1]!, contents);
    return { status: 0 } as ReturnType<typeof spawnSync>;
  });
}

test.each([
  ['both null', null, null],
  ['missing subject', null, 'A complete body.'],
  ['missing body', 'subject', null],
  ['empty subject', '', 'A complete body.'],
  ['empty body', 'subject', ''],
  ['whitespace subject', ' \t\r\n', 'A complete body.'],
  ['whitespace body', 'subject', ' \t\r\n'],
  ['stored legacy subject hint', '(no draft — re-run generate-outreach)', 'A complete body.'],
  ['stored legacy body hint', 'subject', ' (no draft body — re-run generate-outreach to produce outreach copy for this lead)\n'],
] as const)('blocks approval with %s even if the send action is returned', async (_label, subject, body) => {
  const runId = addRun(subject, body);
  promptMock.mockResolvedValueOnce({ action: 'send' }).mockResolvedValueOnce({ action: 'skip' });

  await reviewOutreach(db, sender);

  expect(sender.send).not.toHaveBeenCalled();
  expect(queueStatus()).toBe('drafted');
  expect(choicesAt(0).find(choice => choice.name === 'send')?.disabled).toBeTruthy();
  expect(choicesAt(0).some(choice => choice.name === 'regenerate')).toBe(true);
  expect(console.log).toHaveBeenCalledWith(expect.stringContaining('Approval blocked:'));
  expect(db.prepare('SELECT draft_subject, draft_body FROM agent_runs WHERE id = ?').get(runId))
    .toEqual({ draft_subject: subject, draft_body: body });
});

test('a legacy item without a run has no sendable placeholder and cannot invoke the editor', async () => {
  promptMock.mockResolvedValueOnce({ action: 'send' })
    .mockResolvedValueOnce({ action: 'edit' })
    .mockResolvedValueOnce({ action: 'skip' });

  await reviewOutreach(db, sender);

  expect(sender.send).not.toHaveBeenCalled();
  expect(editorMock).not.toHaveBeenCalled();
  expect(queueStatus()).toBe('drafted');
  expect(choicesAt(0).find(choice => choice.name === 'send')?.disabled).toBeTruthy();
  expect(choicesAt(0).find(choice => choice.name === 'edit')?.disabled).toBe(true);
  expect(console.log).toHaveBeenCalledWith(expect.stringContaining('(missing subject)'));
  expect(console.log).toHaveBeenCalledWith(expect.stringContaining('(missing body)'));
  expect(db.prepare('SELECT COUNT(*) FROM agent_runs').pluck().get()).toBe(0);
});

test('a complete draft can still be approved and sent', async () => {
  addRun('settlement risk', 'Your docs describe settlement. Could we review the architecture?');
  promptMock.mockResolvedValueOnce({ action: 'send' });

  await reviewOutreach(db, sender);

  expect(sender.send).toHaveBeenCalledTimes(1);
  expect(sender.send).toHaveBeenCalledWith(expect.objectContaining({
    subject: 'settlement risk', body: 'Your docs describe settlement. Could we review the architecture?',
  }), expect.objectContaining({ id }));
  expect(queueStatus()).toBe('sent');
  expect(choicesAt(0).find(choice => choice.name === 'send')?.disabled).toBe(false);
});

test('editing fills a legacy draft, persists it, and enables approval', async () => {
  const olderRun = addRun('older subject', 'An older draft.');
  const runId = addRun(null, null);
  editTo('SUBJECT: repaired subject\n\nA complete repaired body.');
  promptMock.mockResolvedValueOnce({ action: 'edit' }).mockResolvedValueOnce({ action: 'send' });

  await reviewOutreach(db, sender);

  expect(choicesAt(0).find(choice => choice.name === 'send')?.disabled).toBeTruthy();
  expect(choicesAt(1).find(choice => choice.name === 'send')?.disabled).toBe(false);
  expect(db.prepare('SELECT draft_subject, draft_body FROM agent_runs WHERE id = ?').get(runId))
    .toEqual({ draft_subject: 'repaired subject', draft_body: 'A complete repaired body.' });
  expect(db.prepare('SELECT draft_subject FROM agent_runs WHERE id = ?').pluck().get(olderRun))
    .toBe('older subject');
  expect(sender.send).toHaveBeenCalledWith(expect.objectContaining({
    subject: 'repaired subject', body: 'A complete repaired body.',
  }), expect.anything());
  expect(queueStatus()).toBe('sent');
});

test('clearing a field in the editor blocks approval again and survives reopening review', async () => {
  addRun('original subject', 'Original body.');
  editTo('SUBJECT: original subject\n\n \t\n');
  promptMock.mockResolvedValueOnce({ action: 'edit' })
    .mockResolvedValueOnce({ action: 'send' })
    .mockResolvedValueOnce({ action: 'skip' });

  await reviewOutreach(db, sender);

  expect(sender.send).not.toHaveBeenCalled();
  expect(queueStatus()).toBe('drafted');
  expect(db.prepare('SELECT draft_body FROM agent_runs').pluck().get()).toBe('');
  expect(choicesAt(1).find(choice => choice.name === 'send')?.disabled).toBeTruthy();

  promptMock.mockReset().mockResolvedValueOnce({ action: 'skip' });
  await reviewOutreach(db, sender);
  expect(choicesAt(0).find(choice => choice.name === 'send')?.disabled).toBeTruthy();
});

test('requesting regeneration preserves history and annotations and returns the item to reviewed', async () => {
  const runId = addRun(null, null);
  db.prepare('UPDATE agent_runs SET input_tokens = 123 WHERE id = ?').run(runId);
  db.prepare(`
    UPDATE queue_items SET agent_run_id = ?, draft_score = 0.1, draft_violations_json = '[]' WHERE id = ?
  `).run(runId, id);
  const before = db.prepare('SELECT profile_json, annotation_json FROM queue_items WHERE id = ?').get(id);
  promptMock.mockResolvedValueOnce({ action: 'regenerate' });

  await reviewOutreach(db, sender);

  expect(queueStatus()).toBe('reviewed');
  expect(sender.send).not.toHaveBeenCalled();
  expect(db.prepare('SELECT profile_json, annotation_json FROM queue_items WHERE id = ?').get(id)).toEqual(before);
  expect(db.prepare('SELECT agent_run_id, draft_score, draft_violations_json FROM queue_items WHERE id = ?').get(id))
    .toEqual({ agent_run_id: runId, draft_score: null, draft_violations_json: null });
  expect(db.prepare('SELECT input_tokens FROM agent_runs WHERE id = ?').pluck().get(runId)).toBe(123);
});

test('a run-less legacy item can request regeneration', async () => {
  promptMock.mockResolvedValueOnce({ action: 'regenerate' });
  await reviewOutreach(db, sender);
  expect(queueStatus()).toBe('reviewed');
  expect(sender.send).not.toHaveBeenCalled();
});

test('an incomplete draft can still be discarded', async () => {
  addRun(null, null);
  promptMock.mockResolvedValueOnce({ action: 'discard' });
  await reviewOutreach(db, sender);
  expect(queueStatus()).toBe('discarded');
  expect(sender.send).not.toHaveBeenCalled();
});

test('interrupting review leaves an incomplete draft available', async () => {
  addRun(null, null);
  promptMock.mockRejectedValueOnce(new Error('cancelled'));
  await reviewOutreach(db, sender);
  expect(queueStatus()).toBe('drafted');
  expect(sender.send).not.toHaveBeenCalled();
});
