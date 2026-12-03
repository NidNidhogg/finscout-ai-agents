import Database from 'better-sqlite3';
import { AgentExecutionHarness, NO_SIGNALS_SENTINEL, ProviderRequestError } from '../AgentExecutionHarness';
import { CodexClient, CodexError } from '../../services/CodexClient';
import { createReviewQueue } from '../../review-queue/ReviewQueue';
import { makeProfile } from '../../review-queue/__fixtures__/factories';
import { FirecrawlFetcher } from '../../enrichment/website/FirecrawlFetcher';

jest.mock('../../services/CodexClient', () => {
  const actual = jest.requireActual('../../services/CodexClient');
  return { ...actual, CodexClient: jest.fn() };
});
jest.mock('../../enrichment/website/FirecrawlFetcher');

const context = { sourceAngle: 'test evidence', hypothesis: 'settlement risk', valueDrop: 'architecture review' };
const draft = 'SUBJECT: settlement risk\n\nGreetings,\n\nOne. Two. Three. Four?\n\nBaron';
let db: Database.Database;
let id: string;
let generate: jest.Mock;

beforeEach(async () => {
  jest.clearAllMocks();
  db = new Database(':memory:');
  const queue = createReviewQueue({ db });
  const profile = makeProfile();
  id = profile.id;
  await queue.push(profile);
  db.prepare("UPDATE queue_items SET status = 'reviewed'").run();
  generate = jest.fn();
  (CodexClient as jest.Mock).mockImplementation(() => ({ generate }));
});

afterEach(() => db.close());

function response(text: string, toolCalls: object[] = []): object {
  return { value: { text, toolCalls }, inputTokens: 100, outputTokens: 20 };
}

test('uses existing research tools and records subscription usage with unknown monetary cost', async () => {
  (FirecrawlFetcher.prototype.fetch as jest.Mock).mockResolvedValue({
    url: 'https://acme.fi', title: 'Acme', markdown: 'Solidity settlement', fetchedAt: new Date(),
  });
  generate.mockResolvedValueOnce(response('', [{
    name: 'crawl_website', url: 'https://acme.fi', query: null, maxResults: null,
  }])).mockResolvedValueOnce(response(draft));
  const harness = new AgentExecutionHarness({ db, provider: 'codex', firecrawlApiKey: 'test' });
  const result = await harness.run(id, context);
  expect(FirecrawlFetcher.prototype.fetch).toHaveBeenCalledWith('https://acme.fi');
  expect(result).toMatchObject({
    provider: 'codex', billingSource: 'chatgpt_subscription', costUsd: null,
    inputTokens: 200, outputTokens: 40, draftSubject: 'settlement risk', status: 'completed',
  });
  expect(db.prepare('SELECT status FROM queue_items').pluck().get()).toBe('drafted');
  expect(db.prepare('SELECT cost_usd_known FROM agent_runs').pluck().get()).toBe(0);
});

test('preserves measured usage and returns the item for retry after a quota error', async () => {
  generate.mockResolvedValueOnce(response('', [{
    name: 'search_x_tweets', url: null, query: 'test', maxResults: 5,
  }])).mockRejectedValueOnce(new CodexError('Codex usage limit reached'));
  const harness = new AgentExecutionHarness({ db, provider: 'codex' });
  await expect(harness.run(id, context)).rejects.toThrow('usage limit');
  expect(db.prepare('SELECT status FROM queue_items').pluck().get()).toBe('reviewed');
  expect(db.prepare('SELECT input_tokens FROM agent_runs').pluck().get()).toBe(100);
});

test('rejects an empty draft instead of marking it drafted', async () => {
  generate.mockResolvedValue(response(''));
  const harness = new AgentExecutionHarness({ db, provider: 'codex' });
  await expect(harness.run(id, context)).rejects.toThrow('empty subject or body');
  expect(db.prepare('SELECT status FROM queue_items').pluck().get()).toBe('reviewed');
});

test('retains the no-signals outcome', async () => {
  generate.mockResolvedValue(response(NO_SIGNALS_SENTINEL));
  const harness = new AgentExecutionHarness({ db, provider: 'codex' });
  await harness.run(id, context);
  expect(db.prepare('SELECT status FROM queue_items').pluck().get()).toBe('discarded');
});

test('records available usage even when the outreach structure is invalid', async () => {
  generate.mockResolvedValue({ value: { malformed: true }, inputTokens: 17, outputTokens: 3 });
  await expect(new AgentExecutionHarness({ db, provider: 'codex' }).run(id, context))
    .rejects.toThrow('invalid outreach response');
  expect(db.prepare('SELECT input_tokens,output_tokens,cost_usd_known FROM agent_runs').get())
    .toEqual({ input_tokens: 17, output_tokens: 3, cost_usd_known: 0 });
});

test('records completed usage carried by an adapter validation error', async () => {
  generate.mockRejectedValue(new CodexError('invalid structured response', { inputTokens: 17, outputTokens: 3 }));
  await expect(new AgentExecutionHarness({ db, provider: 'codex' }).run(id, context))
    .rejects.toThrow('invalid structured response');
  expect(db.prepare('SELECT input_tokens,output_tokens,cost_usd_known FROM agent_runs').get())
    .toEqual({ input_tokens: 17, output_tokens: 3, cost_usd_known: 0 });
});

test('resuming with a different model raises a configuration error without changing saved usage', async () => {
  generate.mockRejectedValueOnce(new CodexError('fixture quota'));
  await expect(new AgentExecutionHarness({ db, provider: 'codex' }).run(id, context)).rejects.toThrow('fixture quota');
  const before = db.prepare('SELECT * FROM agent_runs').get();
  await expect(new AgentExecutionHarness({ db, provider: 'codex', model: 'different-model' }).resumeIfIncomplete(id))
    .rejects.toBeInstanceOf(ProviderRequestError);
  expect(generate).toHaveBeenCalledTimes(1);
  expect(db.prepare('SELECT * FROM agent_runs').get()).toEqual(before);
});
