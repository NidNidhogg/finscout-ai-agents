import { assertTaskBillingAllowed, getAIBillingMode, getAIModel, getAIProvider } from './ai-provider';
import Database from 'better-sqlite3';
import { GoogleGenAI } from '@google/genai';
import { CodexClient } from '../services/CodexClient';
import { extractFounders } from '../enrichment/founders';
import { AgentExecutionHarness } from '../agent/AgentExecutionHarness';

jest.mock('@google/genai', () => ({ ...jest.requireActual('@google/genai'), GoogleGenAI: jest.fn() }));
jest.mock('../services/CodexClient', () => ({ ...jest.requireActual('../services/CodexClient'), CodexClient: jest.fn() }));

const original = { ...process.env };
beforeEach(() => {
  jest.clearAllMocks();
  process.env = { ...original };
  for (const key of ['AI_PROVIDER', 'FOUNDERS_PROVIDER', 'OUTREACH_PROVIDER', 'CODEX_MODEL', 'GEMINI_MODEL',
    'FOUNDERS_MODEL', 'OUTREACH_MODEL', 'AI_BILLING_MODE']) delete process.env[key];
});
afterEach(() => { process.env = { ...original }; });

test('stage providers override the shared provider independently', () => {
  process.env.AI_PROVIDER = 'codex';
  process.env.FOUNDERS_PROVIDER = 'gemini';
  expect(getAIProvider('founders')).toBe('gemini');
  expect(getAIProvider('outreach')).toBe('codex');
});
test.each(['codex', 'gemini'] as const)('%s models use stage, provider, then compatible defaults', provider => {
  const key = provider === 'codex' ? 'CODEX_MODEL' : 'GEMINI_MODEL';
  expect(getAIModel(provider, 'founders')).toBe(provider === 'codex' ? 'codex-default' : 'gemini-2.5-flash');
  process.env[key] = 'shared-model';
  process.env.FOUNDERS_MODEL = 'founder-model';
  process.env.OUTREACH_MODEL = 'outreach-model';
  expect(getAIModel(provider, 'founders')).toBe('founder-model');
  expect(getAIModel(provider, 'outreach')).toBe('outreach-model');
  expect(getAIModel(provider)).toBe('shared-model');
  process.env.FOUNDERS_MODEL = '  ';
  expect(getAIModel(provider, 'founders')).toBe('shared-model');
});
test('legacy billing remains the default; strict mode cannot assume that ChatGPT login prevents credit use', () => {
  expect(getAIBillingMode()).toBe('provider_default');
  expect(() => assertTaskBillingAllowed('founders', 'gemini')).not.toThrow();
  process.env.AI_BILLING_MODE = 'subscription_only';
  expect(() => assertTaskBillingAllowed('founders', 'gemini')).toThrow('blocks the selected paid API');
  expect(() => assertTaskBillingAllowed('outreach', 'codex')).toThrow('credit/overage controls are unknown');
});
test('invalid billing configuration fails without echoing its value', () => {
  process.env.AI_BILLING_MODE = 'do-not-echo-this-value';
  expect(() => getAIBillingMode()).toThrow('must be provider_default or subscription_only');
  try { getAIBillingMode(); } catch (error) { expect(String(error)).not.toContain('do-not-echo'); }
});

test.each(['gemini', 'codex'] as const)('strict billing also blocks direct %s services before schema or model work', async provider => {
  process.env.AI_BILLING_MODE = 'subscription_only';
  const db = new Database(':memory:');
  try {
    expect(() => new AgentExecutionHarness({ db, provider, geminiApiKey: 'fixture' })).toThrow('subscription_only');
    await expect(extractFounders('Alice Example is the CTO.', 'fixture', provider)).rejects.toThrow('subscription_only');
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all()).toEqual([]);
    expect(GoogleGenAI).not.toHaveBeenCalled();
    expect(CodexClient).not.toHaveBeenCalled();
  } finally { db.close(); }
});
