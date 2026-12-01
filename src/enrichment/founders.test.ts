import { extractFounders } from './founders';
import { CodexClient, CodexError } from '../services/CodexClient';

jest.mock('../services/CodexClient', () => {
  const actual = jest.requireActual('../services/CodexClient');
  return { ...actual, CodexClient: jest.fn() };
});

test('Codex founder extraction keeps only contact values present in the source', async () => {
  const generate = jest.fn().mockResolvedValue({
    value: { founders: [{
      name: 'Alice Example', role: 'CTO', xHandle: '@invented',
      linkedinUrl: 'https://linkedin.com/in/invented',
      githubUrl: '', bioSnippet: '', isFoundingEngineer: false,
    }] },
    inputTokens: 100, outputTokens: 20,
  });
  (CodexClient as jest.Mock).mockImplementation(() => ({ generate }));
  const founders = await extractFounders('Alice Example is the CTO.', undefined, 'codex');
  expect(founders).toEqual([{ name: 'Alice Example', role: 'CTO', isFoundingEngineer: false }]);
});

test('a Codex authentication error propagates so the CLI preserves pending work', async () => {
  (CodexClient as jest.Mock).mockImplementation(() => ({
    generate: jest.fn().mockRejectedValue(new CodexError('Sign in with ChatGPT')),
  }));
  await expect(extractFounders('Alice Example is the CTO.', undefined, 'codex'))
    .rejects.toThrow('Sign in with ChatGPT');
});
