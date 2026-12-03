import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'child_process';
import type Database from 'better-sqlite3';
import { prompt } from 'enquirer';
import { reviewOutreach } from './review-outreach';
import { openReviewDatabase } from '../review-queue/database';
import { makeProfile, makeAnnotation } from '../review-queue/__fixtures__/factories';
import type { IMailSender } from '../services/mail-sender';
import { lintDraft } from '../services/draft-linter';

jest.mock('enquirer', () => ({ prompt: jest.fn() }));
jest.mock('child_process', () => ({ spawnSync: jest.fn() }));

const promptMock = jest.mocked(prompt);
const editorMock = jest.mocked(spawnSync);
const CLEAN_SUBJECT = 'settlement risk';
const CLEAN_BODY = 'Greetings,\nYour docs describe settlement. Settlement may drift. iDECP can review the architecture. Would a short review help?\nBaron';
const PLACEHOLDER_BODY = CLEAN_BODY.replace('Your docs', 'Your [Name] docs');
let db: Database.Database;
let directory: string;
let id: string;
let sender: IMailSender & { send: jest.Mock };

beforeEach(() => {
  promptMock.mockReset();
  editorMock.mockReset();
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'clear').mockImplementation(() => undefined);
  directory = mkdtempSync(path.join(os.tmpdir(), 'finscout-draft-review-test-'));
  db = openReviewDatabase(path.join(directory, 'queue.db'));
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
  rmSync(directory, { recursive: true, force: true });
  jest.restoreAllMocks();
});

function addRun(subject: string | null, body: string | null, database = db): string {
  const runId = randomUUID();
  database.prepare(`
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

function editTo(contents: string, ...additionalEdits: string[]): void {
  const edits = [contents, ...additionalEdits];
  editorMock.mockImplementation((...args: unknown[]) => {
    const editorArgs = args[1] as string[];
    writeFileSync(editorArgs[editorArgs.length - 1]!, edits.shift()!);
    return { status: 0 } as ReturnType<typeof spawnSync>;
  });
}

function editorFileAt(index = 0): string {
  const args = editorMock.mock.calls[index]![1] as string[];
  return args[args.length - 1]!;
}

describe('private editor files', () => {
  test('each edit gets a private file and removes its directory after saving', async () => {
    addRun(CLEAN_SUBJECT, CLEAN_BODY);
    const files: { filename: string; fileMode: number; directoryMode: number }[] = [];
    editorMock.mockImplementation((...args: unknown[]) => {
      const editorArgs = args[1] as string[];
      const filename = editorArgs[editorArgs.length - 1]!;
      files.push({ filename, fileMode: statSync(filename).mode, directoryMode: statSync(path.dirname(filename)).mode });
      writeFileSync(filename, 'SUBJECT: ' + CLEAN_SUBJECT + '\n\n' + CLEAN_BODY);
      return { status: 0 } as ReturnType<typeof spawnSync>;
    });
    promptMock.mockResolvedValueOnce({ action: 'edit' }).mockResolvedValueOnce({ action: 'edit' })
      .mockResolvedValueOnce({ action: 'skip' });

    await reviewOutreach(db, sender);

    expect(new Set(files.map(file => file.filename)).size).toBe(2);
    for (const file of files) {
      expect(file.fileMode & 0o077).toBe(0);
      expect(file.directoryMode & 0o077).toBe(0);
      expect(existsSync(file.filename)).toBe(false);
      expect(existsSync(path.dirname(file.filename))).toBe(false);
    }
    expect(sender.send).not.toHaveBeenCalled();
  });

  test('the nano fallback uses the same invocation file and cleans it up', async () => {
    addRun(CLEAN_SUBJECT, CLEAN_BODY);
    editorMock.mockReturnValueOnce({ error: new Error('code unavailable') } as ReturnType<typeof spawnSync>);
    editorMock.mockImplementationOnce((...args: unknown[]) => {
      const argsList = args[1] as string[];
      writeFileSync(argsList[argsList.length - 1]!, 'SUBJECT: ' + CLEAN_SUBJECT + '\n\n' + CLEAN_BODY);
      return { status: 0 } as ReturnType<typeof spawnSync>;
    });
    promptMock.mockResolvedValueOnce({ action: 'edit' }).mockResolvedValueOnce({ action: 'skip' });

    await reviewOutreach(db, sender);

    expect(editorMock.mock.calls.map(call => call[0])).toEqual(['code', 'nano']);
    expect(editorFileAt(0)).toBe(editorFileAt(1));
    expect(existsSync(editorFileAt())).toBe(false);
    expect(existsSync(path.dirname(editorFileAt()))).toBe(false);
  });

  test('an unsuccessful editor cannot save partial contents and leaves no temporary file', async () => {
    const runId = addRun(CLEAN_SUBJECT, CLEAN_BODY);
    editorMock.mockImplementation((...args: unknown[]) => {
      const argsList = args[1] as string[];
      writeFileSync(argsList[argsList.length - 1]!, 'SUBJECT: partial change\n\n' + PLACEHOLDER_BODY);
      return { status: 1 } as ReturnType<typeof spawnSync>;
    });
    promptMock.mockResolvedValueOnce({ action: 'edit' });

    await expect(reviewOutreach(db, sender)).rejects.toMatchObject({ message: expect.stringContaining('Editor') });

    expect(db.prepare('SELECT draft_subject, draft_body FROM agent_runs WHERE id = ?').get(runId))
      .toEqual({ draft_subject: CLEAN_SUBJECT, draft_body: CLEAN_BODY });
    expect(existsSync(editorFileAt())).toBe(false);
    expect(existsSync(path.dirname(editorFileAt()))).toBe(false);
    expect(sender.send).not.toHaveBeenCalled();
  });

  test('a read failure still removes the invocation directory', async () => {
    addRun(CLEAN_SUBJECT, CLEAN_BODY);
    editorMock.mockImplementation((...args: unknown[]) => {
      const argsList = args[1] as string[];
      unlinkSync(argsList[argsList.length - 1]!);
      return { status: 0 } as ReturnType<typeof spawnSync>;
    });
    promptMock.mockResolvedValueOnce({ action: 'edit' });

    await expect(reviewOutreach(db, sender)).rejects.toMatchObject({ code: 'ENOENT' });

    expect(existsSync(editorFileAt())).toBe(false);
    expect(existsSync(path.dirname(editorFileAt()))).toBe(false);
  });

  test('failure to launch both editors removes the file without saving', async () => {
    addRun(CLEAN_SUBJECT, CLEAN_BODY);
    editorMock.mockReturnValueOnce({ error: new Error('code unavailable') } as ReturnType<typeof spawnSync>)
      .mockReturnValueOnce({ error: new Error('nano unavailable') } as ReturnType<typeof spawnSync>);
    promptMock.mockResolvedValueOnce({ action: 'edit' });

    await expect(reviewOutreach(db, sender)).rejects.toMatchObject({ message: 'nano unavailable' });

    expect(existsSync(editorFileAt())).toBe(false);
    expect(existsSync(path.dirname(editorFileAt()))).toBe(false);
    expect(sender.send).not.toHaveBeenCalled();
  });
});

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

test('a legacy subject hint saved by the editor stays missing and cannot be sent', async () => {
  const runId = addRun('original subject', 'Original body.');
  editTo('SUBJECT: (no draft — re-run generate-outreach)\n\nOriginal body.');
  promptMock.mockResolvedValueOnce({ action: 'edit' })
    .mockResolvedValueOnce({ action: 'send' })
    .mockResolvedValueOnce({ action: 'skip' });

  await reviewOutreach(db, sender);

  expect(db.prepare('SELECT draft_subject, draft_body FROM agent_runs WHERE id = ?').get(runId))
    .toEqual({ draft_subject: '', draft_body: 'Original body.' });
  expect(choicesAt(1).find(choice => choice.name === 'send')?.disabled).toBeTruthy();
  expect(console.log).toHaveBeenCalledWith(expect.stringContaining('(missing subject)'));
  expect(sender.send).not.toHaveBeenCalled();
  expect(queueStatus()).toBe('drafted');
});

test('a legacy body hint saved by the editor stays missing and cannot be sent', async () => {
  const runId = addRun('original subject', 'Original body.');
  editTo('SUBJECT: original subject\n\n \t(no draft body — re-run generate-outreach to produce outreach copy for this lead)\n');
  promptMock.mockResolvedValueOnce({ action: 'edit' })
    .mockResolvedValueOnce({ action: 'send' })
    .mockResolvedValueOnce({ action: 'skip' });

  await reviewOutreach(db, sender);

  expect(db.prepare('SELECT draft_subject, draft_body FROM agent_runs WHERE id = ?').get(runId))
    .toEqual({ draft_subject: 'original subject', draft_body: '' });
  expect(choicesAt(1).find(choice => choice.name === 'send')?.disabled).toBeTruthy();
  expect(console.log).toHaveBeenCalledWith(expect.stringContaining('(missing body)'));
  expect(sender.send).not.toHaveBeenCalled();
  expect(queueStatus()).toBe('drafted');
});

test('a second edit replaces saved legacy hints with a complete draft and restores approval', async () => {
  const runId = addRun(null, null);
  editTo(
    'SUBJECT: (no draft — re-run generate-outreach)\n\n(no draft body — re-run generate-outreach to produce outreach copy for this lead)',
    'SUBJECT: repaired subject\n\nA complete repaired body.',
  );
  let afterHints: unknown;
  promptMock.mockResolvedValueOnce({ action: 'edit' })
    .mockImplementationOnce(async () => {
      afterHints = db.prepare('SELECT draft_subject, draft_body FROM agent_runs WHERE id = ?').get(runId);
      return { action: 'edit' };
    })
    .mockResolvedValueOnce({ action: 'send' });

  await reviewOutreach(db, sender);

  expect(afterHints).toEqual({ draft_subject: '', draft_body: '' });
  expect(choicesAt(1).find(choice => choice.name === 'send')?.disabled).toBeTruthy();
  expect(choicesAt(2).find(choice => choice.name === 'send')?.disabled).toBe(false);
  expect(db.prepare('SELECT draft_subject, draft_body FROM agent_runs WHERE id = ?').get(runId))
    .toEqual({ draft_subject: 'repaired subject', draft_body: 'A complete repaired body.' });
  expect(sender.send).toHaveBeenCalledTimes(1);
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

describe('lint results after editing', () => {
  test('adding a placeholder saves its score and warning and refreshes the screen', async () => {
    const runId = addRun(CLEAN_SUBJECT, CLEAN_BODY);
    db.prepare("UPDATE queue_items SET draft_score = 1, draft_violations_json = '[]'").run();
    editTo('SUBJECT: ' + CLEAN_SUBJECT + '\n\n' + PLACEHOLDER_BODY);
    promptMock.mockResolvedValueOnce({ action: 'edit' }).mockResolvedValueOnce({ action: 'skip' });

    await reviewOutreach(db, sender);

    const row = db.prepare('SELECT draft_score, draft_violations_json FROM queue_items').get() as {
      draft_score: number; draft_violations_json: string;
    };
    expect(row.draft_score).toBe(0.6);
    expect(JSON.parse(row.draft_violations_json)).toEqual([
      expect.objectContaining({ rule: 'no_placeholders', severity: 'hard' }),
    ]);
    expect(db.prepare('SELECT draft_subject, draft_body FROM agent_runs WHERE id = ?').get(runId))
      .toEqual({ draft_subject: CLEAN_SUBJECT, draft_body: PLACEHOLDER_BODY });
    expect(console.log).toHaveBeenCalledWith(expect.stringMatching(/LINT 0\.60.*no_placeholders/));
    expect(queueStatus()).toBe('drafted');
    expect(sender.send).not.toHaveBeenCalled();
  });

  test('removing a placeholder clears the warning immediately and survives reopening review', async () => {
    addRun(CLEAN_SUBJECT, PLACEHOLDER_BODY);
    const result = lintDraft({ subject: CLEAN_SUBJECT, body: PLACEHOLDER_BODY }, makeProfile({ id }));
    db.prepare('UPDATE queue_items SET draft_score = ?, draft_violations_json = ?')
      .run(result.score, JSON.stringify(result.violations));
    editTo('SUBJECT: ' + CLEAN_SUBJECT + '\n\n' + CLEAN_BODY);
    promptMock.mockResolvedValueOnce({ action: 'edit' }).mockResolvedValueOnce({ action: 'skip' });

    await reviewOutreach(db, sender);

    expect(db.prepare('SELECT draft_score, draft_violations_json FROM queue_items').get())
      .toEqual({ draft_score: 1, draft_violations_json: '[]' });
    expect(console.log).toHaveBeenCalledWith(expect.stringMatching(/LINT 1\.00.*no violations/));

    jest.mocked(console.log).mockClear();
    promptMock.mockReset().mockResolvedValueOnce({ action: 'skip' });
    await reviewOutreach(db, sender);

    expect(console.log).toHaveBeenCalledWith(expect.stringMatching(/LINT 1\.00.*no violations/));
    expect(console.log).not.toHaveBeenCalledWith(expect.stringContaining('no_placeholders'));
    expect(sender.send).not.toHaveBeenCalled();
  });

  test('a lint metadata write failure rolls back the edited text and score together', async () => {
    const runId = addRun(CLEAN_SUBJECT, CLEAN_BODY);
    db.prepare("UPDATE queue_items SET draft_score = 1, draft_violations_json = '[]'").run();
    const originalRun = db.prepare('SELECT * FROM agent_runs WHERE id = ?').get(runId);
    const originalQueue = db.prepare('SELECT * FROM queue_items').get();
    db.exec(`CREATE TRIGGER reject_lint BEFORE UPDATE OF draft_score ON queue_items
      BEGIN SELECT RAISE(ABORT, 'lint metadata rejected'); END`);
    editTo('SUBJECT: changed subject\n\n' + PLACEHOLDER_BODY);
    promptMock.mockResolvedValueOnce({ action: 'edit' });

    await expect(reviewOutreach(db, sender)).rejects.toMatchObject({ message: 'lint metadata rejected' });

    expect(db.prepare('SELECT * FROM agent_runs WHERE id = ?').get(runId)).toEqual(originalRun);
    expect(db.prepare('SELECT * FROM queue_items').get()).toEqual(originalQueue);
    expect(existsSync(editorFileAt())).toBe(false);
    expect(existsSync(path.dirname(editorFileAt()))).toBe(false);
    expect(sender.send).not.toHaveBeenCalled();
  });

  test.each([
    ['subject', '', CLEAN_BODY, 0.6, 'subject_present'],
    ['body', CLEAN_SUBJECT, '', 0, 'salutation_present'],
  ] as const)('an empty edited %s gets fresh lint results and remains blocked', async (_label, subject, body, score, rule) => {
    addRun(CLEAN_SUBJECT, CLEAN_BODY);
    db.prepare("UPDATE queue_items SET draft_score = 1, draft_violations_json = '[]'").run();
    editTo('SUBJECT: ' + subject + '\n\n' + body);
    promptMock.mockResolvedValueOnce({ action: 'edit' })
      .mockResolvedValueOnce({ action: 'send' }).mockResolvedValueOnce({ action: 'skip' });

    await reviewOutreach(db, sender);

    const row = db.prepare('SELECT draft_score, draft_violations_json FROM queue_items').get() as {
      draft_score: number; draft_violations_json: string;
    };
    expect(row.draft_score).toBe(score);
    expect(JSON.parse(row.draft_violations_json)).toContainEqual(expect.objectContaining({ rule }));
    expect(choicesAt(1).find(choice => choice.name === 'send')?.disabled).toBeTruthy();
    expect(queueStatus()).toBe('drafted');
    expect(sender.send).not.toHaveBeenCalled();
  });

  test.each(['same run', 'replacement run', 'active generation', 'changed profile'])(
    'does not save over a %s changed while the editor was open', async (change) => {
      const runId = addRun(CLEAN_SUBJECT, CLEAN_BODY);
      const peer = openReviewDatabase(db.name);
      let updatedQueue: unknown;
      let updatedRuns: unknown;
      editorMock.mockImplementation((...args: unknown[]) => {
        if (change === 'same run') {
          peer.prepare('UPDATE agent_runs SET draft_subject = ? WHERE id = ?').run('newer subject', runId);
        } else if (change === 'replacement run') {
          const replacementId = addRun('replacement subject', CLEAN_BODY, peer);
          peer.prepare('UPDATE queue_items SET agent_run_id = ?').run(replacementId);
        } else if (change === 'active generation') {
          peer.prepare("UPDATE queue_items SET status = 'agent-running', agent_run_token = 'new-owner'").run();
        } else {
          const profile = JSON.parse(peer.prepare('SELECT profile_json FROM queue_items').pluck().get() as string);
          profile.team.founders = [{ name: 'Alice Example' }];
          peer.prepare('UPDATE queue_items SET profile_json = ?').run(JSON.stringify(profile));
        }
        peer.prepare("UPDATE queue_items SET draft_score = 0.9, draft_violations_json = '[]'").run();
        updatedQueue = peer.prepare('SELECT * FROM queue_items').get();
        updatedRuns = peer.prepare('SELECT * FROM agent_runs ORDER BY rowid').all();
        const editorArgs = args[1] as string[];
        writeFileSync(editorArgs[editorArgs.length - 1]!, 'SUBJECT: stale edit\n\n' + PLACEHOLDER_BODY);
        return { status: 0 } as ReturnType<typeof spawnSync>;
      });
      promptMock.mockResolvedValueOnce({ action: 'edit' }).mockResolvedValueOnce({ action: 'send' });

      try {
        await reviewOutreach(db, sender);

        expect(db.prepare('SELECT * FROM queue_items').get()).toEqual(updatedQueue);
        expect(db.prepare('SELECT * FROM agent_runs ORDER BY rowid').all()).toEqual(updatedRuns);
        expect(sender.send).not.toHaveBeenCalled();
        expect(console.log).toHaveBeenCalledWith(expect.stringContaining('Edits were not saved'));
      } finally {
        peer.close();
      }
    },
  );
});

describe('regeneration from a stale review session', () => {
  let peer: Database.Database;

  beforeEach(() => {
    peer = openReviewDatabase(db.name);
  });

  afterEach(() => {
    peer.close();
  });

  test.each(['missing run', 'incomplete run'])(
    'preserves a replacement draft when the old view showed %s', async (original) => {
      if (original === 'incomplete run') addRun(null, null);
      let replacementQueue: unknown;
      let replacementRuns: unknown;
      promptMock.mockImplementationOnce(async () => {
        peer.prepare("UPDATE queue_items SET status = 'reviewed' WHERE id = ?").run(id);
        const replacementId = addRun('replacement subject', 'Replacement body.', peer);
        peer.prepare('UPDATE agent_runs SET input_tokens = 123 WHERE id = ?').run(replacementId);
        peer.prepare(`
          UPDATE queue_items SET status = 'drafted', agent_run_id = ?,
            draft_score = 1, draft_violations_json = '[]' WHERE id = ?
        `).run(replacementId, id);
        replacementQueue = peer.prepare('SELECT * FROM queue_items WHERE id = ?').get(id);
        replacementRuns = peer.prepare('SELECT * FROM agent_runs ORDER BY rowid').all();
        return { action: 'regenerate' };
      });

      await reviewOutreach(db, sender);

      expect(queueStatus()).toBe('drafted');
      expect(db.prepare('SELECT * FROM queue_items WHERE id = ?').get(id)).toEqual(replacementQueue);
      expect(db.prepare('SELECT * FROM agent_runs ORDER BY rowid').all()).toEqual(replacementRuns);
      expect(sender.send).not.toHaveBeenCalled();
      expect(console.log).toHaveBeenCalledWith(expect.stringContaining('Regeneration skipped.'));
    },
  );

  test.each([
    ['completed text', 'new subject', 'New body.'],
    ['subject only', 'new subject', null],
    ['body only', null, 'New body.'],
  ] as const)('preserves %s edited in the same run by another session', async (_label, subject, body) => {
    const runId = addRun(null, null);
    let updatedQueue: unknown;
    let updatedRun: unknown;
    promptMock.mockImplementationOnce(async () => {
      peer.prepare('UPDATE agent_runs SET draft_subject = ?, draft_body = ? WHERE id = ?')
        .run(subject, body, runId);
      peer.prepare('UPDATE queue_items SET draft_score = 0.9 WHERE id = ?').run(id);
      updatedQueue = peer.prepare('SELECT * FROM queue_items WHERE id = ?').get(id);
      updatedRun = peer.prepare('SELECT * FROM agent_runs WHERE id = ?').get(runId);
      return { action: 'regenerate' };
    });

    await reviewOutreach(db, sender);

    expect(db.prepare('SELECT * FROM queue_items WHERE id = ?').get(id)).toEqual(updatedQueue);
    expect(db.prepare('SELECT * FROM agent_runs WHERE id = ?').get(runId)).toEqual(updatedRun);
    expect(sender.send).not.toHaveBeenCalled();
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('Regeneration skipped.'));
  });

  test.each(['reviewed', 'agent-running', 'sent', 'discarded'])(
    'preserves a queue item that has moved to %s', async (status) => {
      addRun(null, null);
      let updated: unknown;
      promptMock.mockImplementationOnce(async () => {
        peer.prepare('UPDATE queue_items SET status = ?, draft_score = 0.5 WHERE id = ?').run(status, id);
        updated = peer.prepare('SELECT * FROM queue_items WHERE id = ?').get(id);
        return { action: 'regenerate' };
      });

      await reviewOutreach(db, sender);

      expect(db.prepare('SELECT * FROM queue_items WHERE id = ?').get(id)).toEqual(updated);
      expect(sender.send).not.toHaveBeenCalled();
      expect(console.log).toHaveBeenCalledWith(expect.stringContaining('Regeneration skipped.'));
    },
  );

  test('a complete draft cannot be requeued by returning an unavailable regeneration action', async () => {
    addRun('complete subject', 'Complete body.');
    promptMock.mockResolvedValueOnce({ action: 'regenerate' });

    await reviewOutreach(db, sender);

    expect(queueStatus()).toBe('drafted');
    expect(sender.send).not.toHaveBeenCalled();
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('Regeneration skipped.'));
  });
});
