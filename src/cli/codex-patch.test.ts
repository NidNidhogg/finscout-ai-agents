import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, symlinkSync, mkdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { applyCodexPatch } from './codex-patch';
import { CodexClient, CodexError } from '../services/CodexClient';

let directory: string;
let root: string;
let generate: jest.SpiedFunction<CodexClient['generate']>;

function git(...args: string[]): string {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8' });
}

function change(filename: string, before: string, after: string): string {
  writeFileSync(path.join(root, filename), after);
  const patch = git('diff', '--', filename);
  writeFileSync(path.join(root, filename), before);
  return patch;
}

function propose(patch: string) {
  generate.mockResolvedValue({ value: { patch }, inputTokens: 100, outputTokens: 20 });
}

beforeEach(() => {
  directory = mkdtempSync(path.join(os.tmpdir(), 'finscout-patch-'));
  root = path.join(directory, 'repo');
  mkdirSync(root);
  git('init', '--quiet');
  git('config', 'user.name', 'Patch Test');
  git('config', 'user.email', 'patch-test@example.com');
  writeFileSync(path.join(root, 'source.txt'), 'broken\n');
  writeFileSync(path.join(root, 'keep.txt'), 'unchanged\n');
  git('add', '.');
  git('commit', '--quiet', '-m', 'Initial source');
  generate = jest.spyOn(CodexClient.prototype, 'generate');
  jest.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  jest.restoreAllMocks();
  rmSync(directory, { recursive: true, force: true });
});

test('applies a valid text proposal and preserves existing staged work', async () => {
  const patch = change('source.txt', 'broken\n', 'fixed\n');
  writeFileSync(path.join(root, 'keep.txt'), 'staged work\n');
  git('add', 'keep.txt');
  const staged = git('diff', '--cached');
  propose(patch);
  await applyCodexPatch(root, 'source.txt check failed');
  expect(readFileSync(path.join(root, 'source.txt'), 'utf8')).toBe('fixed\n');
  expect(git('diff', '--cached')).toBe(staged);
  expect(generate.mock.calls[0][0]).toContain('broken');
});

test('supports filenames containing spaces through Git path parsing', async () => {
  writeFileSync(path.join(root, 'file name.txt'), 'before\n');
  git('add', 'file name.txt');
  git('commit', '--quiet', '-m', 'Add spaced name');
  propose(change('file name.txt', 'before\n', 'after\n'));
  await applyCodexPatch(root, 'file name.txt failed', 'file name.txt');
  expect(readFileSync(path.join(root, 'file name.txt'), 'utf8')).toBe('after\n');
});

test('rejects all changes before application when any file is outside the scope', async () => {
  propose(change('source.txt', 'broken\n', 'fixed\n') +
    change('keep.txt', 'unchanged\n', 'changed\n'));
  await expect(applyCodexPatch(root, 'failure', 'source.txt')).rejects.toThrow('scope lock');
  expect(git('status', '--porcelain')).toBe('');
});

test('rejects protected metadata paths', async () => {
  const original = readFileSync(path.join(root, '.git/config'), 'utf8');
  propose([
    'diff --git a/.git/config b/.git/config', '--- a/.git/config', '+++ b/.git/config',
    '@@ -1 +1 @@', '-[core]', '+[unsafe]', '',
  ].join('\n'));
  await expect(applyCodexPatch(root, 'failure')).rejects.toThrow();
  expect(readFileSync(path.join(root, '.git/config'), 'utf8')).toBe(original);
});

test('rejects paths through a symlink', async () => {
  const outside = path.join(directory, 'outside');
  mkdirSync(outside);
  writeFileSync(path.join(outside, 'victim.txt'), 'original\n');
  symlinkSync(outside, path.join(root, 'linked'));
  propose([
    'diff --git a/linked/victim.txt b/linked/victim.txt',
    '--- a/linked/victim.txt', '+++ b/linked/victim.txt',
    '@@ -1 +1 @@', '-original', '+changed', '',
  ].join('\n'));
  await expect(applyCodexPatch(root, 'failure')).rejects.toThrow('symlinks');
  expect(readFileSync(path.join(outside, 'victim.txt'), 'utf8')).toBe('original\n');
});

test('excludes credentials from model context', async () => {
  writeFileSync(path.join(root, '.env'), 'API_KEY=must-not-send');
  writeFileSync(path.join(root, 'auth.json'), '{"token":"must-not-send"}');
  propose(change('source.txt', 'broken\n', 'fixed\n'));
  await applyCodexPatch(root, 'source.txt failure');
  expect(generate.mock.calls[0][0]).not.toContain('must-not-send');
});

test('rejects creation of a new symlink', async () => {
  propose([
    'diff --git a/link b/link', 'new file mode 120000',
    '--- /dev/null', '+++ b/link', '@@ -0,0 +1 @@', '+../outside', '',
  ].join('\n'));
  await expect(applyCodexPatch(root, 'failure')).rejects.toThrow('regular text files');
  expect(git('status', '--porcelain')).toBe('');
});

test.each(['', 'not a diff', 'diff --git a/x b/y\nrename from x\nrename to y\n'])(
  'rejects an unusable proposal without changing the source', async (patch) => {
    propose(patch);
    await expect(applyCodexPatch(root, 'failure')).rejects.toThrow();
    expect(git('status', '--porcelain')).toBe('');
  },
);

test('preserves the source when the subscription quota fails', async () => {
  generate.mockRejectedValue(new CodexError('Codex usage limit reached'));
  await expect(applyCodexPatch(root, 'failure')).rejects.toThrow('usage limit');
  expect(git('status', '--porcelain')).toBe('');
});
