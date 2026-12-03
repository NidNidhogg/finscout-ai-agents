import Database from 'better-sqlite3';
import { GoogleGenAI } from '@google/genai';
import { AgentExecutionHarness, ProviderRequestError, RunOwnershipLostError } from '../AgentExecutionHarness';
import { makeProfile } from '../../review-queue/__fixtures__/factories';
import { openReviewDatabase } from '../../review-queue/database';
import { formatUsageReport, restoreUsage } from '../usage';
import type { UsageCheckpoint } from '../usage';

jest.mock('@google/genai', () => {
  const actual = jest.requireActual('@google/genai');
  return { ...actual, GoogleGenAI: jest.fn() };
});

const context = { sourceAngle: 'fixture', hypothesis: 'settlement', valueDrop: 'review' };
const draft = 'SUBJECT: settlement risk\n\nGreetings,\nYour docs describe settlement. Settlement may drift. iDECP can review it. Would a review help?\nBaron';
let db: Database.Database;
let id: string;
let generate: jest.Mock;

function text(value = draft, input?: number, output?: number) {
  return { text: value, candidates: [{ content: { role: 'model', parts: [{ text: value }] } }],
    usageMetadata: { promptTokenCount: input, candidatesTokenCount: output } };
}
function tool(input = 100, output = 20) {
  const functionCall = { name: 'search_x_tweets', args: { query: 'fixture', maxResults: 5 } };
  return { candidates: [{ content: { role: 'model', parts: [{ functionCall }] } }],
    functionCalls: [functionCall], usageMetadata: { promptTokenCount: input, candidatesTokenCount: output } };
}
function harness() { return new AgentExecutionHarness({ db, geminiApiKey: 'fixture' }); }
function usage(): UsageCheckpoint {
  return JSON.parse(db.prepare('SELECT usage_json FROM agent_runs').pluck().get() as string) as UsageCheckpoint;
}
beforeEach(() => {
  db = openReviewDatabase(':memory:');
  const profile = makeProfile();
  id = profile.id;
  db.prepare("INSERT INTO queue_items(id,profile_json,status,enqueued_at) VALUES (?,?,'reviewed',?)")
    .run(id, JSON.stringify(profile), new Date().toISOString());
  generate = jest.fn();
  jest.mocked(GoogleGenAI).mockImplementation(() => ({ models: { generateContent: generate } }) as unknown as GoogleGenAI);
});
afterEach(() => { jest.restoreAllMocks(); db.close(); });

test('a failed second call keeps first usage; resume adds only new usage and repeated resume is a no-op', async () => {
  generate.mockResolvedValueOnce(tool()).mockRejectedValueOnce(new Error('fixture quota'));
  await expect(harness().run(id, context)).rejects.toThrow('fixture quota');
  expect(usage()).toMatchObject({ inputTokens: 100, outputTokens: 20, responses: 1 });
  expect(formatUsageReport(db)).toContain('100 input + 20 output');
  expect(formatUsageReport(db)).toContain('failed=1');
  const before = db.prepare('SELECT history_json FROM agent_runs').pluck().get();
  generate.mockImplementationOnce(async ({ contents }) => {
    expect(JSON.stringify(contents)).toBe(before);
    return text(draft, 30, 7);
  });
  const result = await harness().resumeIfIncomplete(id);
  expect(result).toMatchObject({ inputTokens: 130, outputTokens: 27, status: 'completed' });
  expect(usage().responses).toBe(2);
  expect(usage().costUsd).toBeCloseTo(0.0001065, 12);
  expect(formatUsageReport(db)).toContain('130 input + 27 output');
  expect(await harness().resumeIfIncomplete(id)).toBeNull();
  expect(generate).toHaveBeenCalledTimes(3);
  expect(usage().responses).toBe(2);
});

test.each(['ABORT', 'IGNORE'])('a %s usage-write failure rolls back the response history and metrics together', async (action) => {
  db.exec(`CREATE TRIGGER reject_usage BEFORE UPDATE OF usage_json ON agent_runs
    BEGIN SELECT RAISE(${action}${action === 'ABORT' ? ", 'fixture usage failure'" : ''}); END`);
  generate.mockResolvedValue(text(draft, 100, 20));
  await expect(harness().run(id, context)).rejects.toMatchObject({
    message: action === 'ABORT' ? 'fixture usage failure' : 'Response usage could not be saved.',
  });
  const history = JSON.parse(db.prepare('SELECT history_json FROM agent_runs').pluck().get() as string);
  expect(history).toHaveLength(1);
  expect(usage()).toMatchObject({ responses: 0, inputTokens: null, outputTokens: null });
  db.exec('DROP TRIGGER reject_usage');
  generate.mockResolvedValue(text(draft, 30, 7));
  await harness().resumeIfIncomplete(id);
  expect(usage()).toMatchObject({ responses: 1, inputTokens: 30, outputTokens: 7 });
});

test('response usage is durable before tools; takeover completes pending tools without recounting', async () => {
  generate.mockResolvedValueOnce(tool()).mockResolvedValueOnce(text(draft, 30, 7));
  const worker = harness();
  // Revoke the owner exactly when dispatch begins, after the response checkpoint.
  const dispatch = jest.spyOn(worker as unknown as { dispatchTool: () => Promise<object> }, 'dispatchTool');
  dispatch.mockImplementationOnce(async () => {
    expect(usage()).toMatchObject({ responses: 1, inputTokens: 100 });
    const history = JSON.parse(db.prepare('SELECT history_json FROM agent_runs').pluck().get() as string);
    expect(history).toHaveLength(2);
    db.prepare("UPDATE queue_items SET agent_run_token=NULL, agent_heartbeat_at=NULL").run();
    return {};
  });
  await expect(worker.run(id, context)).rejects.toBeInstanceOf(RunOwnershipLostError);
  const resumed = await harness().resumeIfIncomplete(id);
  expect(resumed).toMatchObject({ inputTokens: 130, outputTokens: 27 });
  expect(usage().responses).toBe(2);
  expect(generate).toHaveBeenCalledTimes(2);
});

test('restoring a saved final response finishes without requesting or counting another response', async () => {
  generate.mockResolvedValue(text(draft, 100, 20));
  db.exec("CREATE TRIGGER reject_finish BEFORE UPDATE OF draft_body ON agent_runs BEGIN SELECT RAISE(ABORT,'fixture finish failure'); END");
  await expect(harness().run(id, context)).rejects.toMatchObject({ message: 'fixture finish failure' });
  expect(usage().responses).toBe(1);
  db.exec('DROP TRIGGER reject_finish');
  expect(await harness().resumeIfIncomplete(id)).toMatchObject({ status: 'completed', inputTokens: 100 });
  expect(generate).toHaveBeenCalledTimes(1);
  expect(usage().responses).toBe(1);
});

test('unknown, partial, zero and invalid metrics are not fabricated', async () => {
  generate.mockResolvedValueOnce(tool()).mockResolvedValueOnce(text(draft));
  await harness().run(id, context);
  expect(usage()).toMatchObject({ inputTokens: 100, outputTokens: 20, responses: 2, missingInput: 1, missingOutput: 1, missingCost: 1 });
  expect(formatUsageReport(db)).toContain('input=1, output=1, cost=1');
  expect(formatUsageReport(db)).toContain('subtotals, not a billing total');
  db.prepare("UPDATE queue_items SET status='reviewed'").run();
  generate.mockResolvedValue(text(draft, 0, -4));
  const record = await harness().run(id, context);
  expect(record.usage).toMatchObject({ inputTokens: 0, outputTokens: null, costUsd: null });
});

test('a response without candidates still records its available usage', async () => {
  generate.mockResolvedValue({ usageMetadata: { promptTokenCount: 9, candidatesTokenCount: 2 } });
  await expect(harness().run(id, context)).rejects.toThrow('no candidates');
  expect(usage()).toMatchObject({ inputTokens: 9, outputTokens: 2, responses: 1 });
});

test('reports completed, discarded and failed attempts once, independent of the current queue state', async () => {
  generate.mockResolvedValueOnce(text('NO_SIGNALS_FOUND', 100, 20));
  await harness().run(id, context);
  db.prepare("UPDATE queue_items SET status='reviewed'").run();
  generate.mockResolvedValueOnce(tool(30, 7)).mockRejectedValueOnce(new Error('fixture failure'));
  await expect(harness().run(id, context)).rejects.toThrow();
  const report = formatUsageReport(db);
  expect(report).toContain('Runs: 2; recorded responses: 2');
  expect(report).toContain('130 input + 27 output');
  expect(report).toContain('completed=1');
  expect(report).toContain('failed=1');
});

test('legacy nonzero aggregates survive, while legacy zero defaults remain unknown', () => {
  expect(restoreUsage({ input_tokens: 123, output_tokens: 0, cost_usd: 0, cost_usd_known: 1, usage_json: null }))
    .toMatchObject({ legacy: true, inputTokens: 123, outputTokens: null, costUsd: null, responses: 0 });
});

test.each([
  ['absent', undefined, undefined, null, null, null],
  ['reported zero', 0, 0, 0, 0, 0],
] as const)('a response with %s usage retains the distinction between zero and unknown', async (_label, input, output, expectedInput, expectedOutput, expectedCost) => {
  generate.mockResolvedValue(text(draft, input, output));
  expect(await harness().run(id, context)).toMatchObject({ inputTokens: expectedInput, outputTokens: expectedOutput, costUsd: expectedCost });
});

test('unknown model pricing stays unknown even when token usage is available', async () => {
  generate.mockResolvedValue(text(draft, 100, 20));
  const record = await new AgentExecutionHarness({ db, geminiApiKey: 'fixture', model: 'unknown-model' }).run(id, context);
  expect(record).toMatchObject({ inputTokens: 100, outputTokens: 20, costUsd: null });
  expect(formatUsageReport(db)).toContain('Known API cost estimate: unknown');
});

test('identical repeated responses and the budget final response each contribute once', async () => {
  generate.mockResolvedValueOnce(tool(10, 2)).mockResolvedValueOnce(tool(10, 2))
    .mockResolvedValueOnce(tool(10, 2)).mockResolvedValueOnce(text(draft, 3, 1));
  expect(await harness().run(id, context)).toMatchObject({ status: 'budget_exhausted', inputTokens: 33, outputTokens: 7 });
  expect(usage().responses).toBe(4);
  expect(generate).toHaveBeenCalledTimes(4);
});

test('a provider failure before any response leaves unknown metrics instead of invented zero usage', async () => {
  generate.mockRejectedValue(new Error('fixture authentication failure'));
  await expect(harness().run(id, context)).rejects.toThrow('authentication failure');
  expect(usage()).toMatchObject({ responses: 0, inputTokens: null, outputTokens: null, costUsd: null });
  expect(formatUsageReport(db)).toContain('unknown input + unknown output');
});

test('a resumed Gemini request failure retains its batch-level type and the previous usage', async () => {
  generate.mockResolvedValueOnce(tool()).mockRejectedValueOnce(new Error('fixture quota'));
  await expect(harness().run(id, context)).rejects.toBeInstanceOf(ProviderRequestError);
  const failure = new Error('fixture authentication failure');
  generate.mockRejectedValueOnce(failure);
  await expect(harness().resumeIfIncomplete(id)).rejects.toMatchObject({ name: 'ProviderRequestError', cause: failure });
  expect(usage()).toMatchObject({ inputTokens: 100, outputTokens: 20, responses: 1 });
});

test.each(['success', 'failure'])('late %s cannot add usage after another worker takes over', async (outcome) => {
  let release!: (value: ReturnType<typeof text>) => void;
  let reject!: (error: Error) => void;
  let ready!: () => void;
  const pending = new Promise<ReturnType<typeof text>>((resolve, failure) => { release = resolve; reject = failure; });
  const waiting = new Promise<void>(resolve => { ready = resolve; });
  generate.mockResolvedValueOnce(tool()).mockImplementationOnce(() => { ready(); return pending; })
    .mockResolvedValueOnce(text(draft, 30, 7));
  const old = harness().run(id, context).catch((error: unknown) => error);
  await waiting;
  const oldId = db.prepare('SELECT id FROM agent_runs').pluck().get();
  db.prepare('UPDATE queue_items SET agent_heartbeat_at=NULL').run();
  await harness().run(id, context);
  const before = db.prepare('SELECT * FROM agent_runs WHERE id=?').get(oldId);
  if (outcome === 'success') release(text(draft, 999, 999));
  else reject(new Error('late fixture error'));
  expect(await old).toBeInstanceOf(RunOwnershipLostError);
  expect(db.prepare('SELECT * FROM agent_runs WHERE id=?').get(oldId)).toEqual(before);
  expect(formatUsageReport(db)).toContain('130 input + 27 output');
  expect(formatUsageReport(db)).toContain('Runs: 2; recorded responses: 2');
});
