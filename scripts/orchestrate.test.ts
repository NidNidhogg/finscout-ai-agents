import { execFileSync, spawnSync } from 'node:child_process';
import type { SpawnSyncReturns } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const orchestrator = path.join(__dirname, 'orchestrate.sh');
const qualityGate = path.join(__dirname, 'quality-gate.sh');

let fixture: string;
let repository: string;
let bin: string;
let callsFile: string;

function git(...args: string[]): string {
  return execFileSync('git', args, { cwd: repository, encoding: 'utf8' }).trim();
}

function writeExecutable(name: string, body: string): void {
  fs.writeFileSync(path.join(bin, name), '#!/usr/bin/env bash\nset -euo pipefail\n' + body, {
    mode: 0o755,
  });
}

function writeCodexExecutable(): void {
  const patch = [
    'diff --git a/source.txt b/source.txt',
    '--- a/source.txt', '+++ b/source.txt', '@@ -1 +1 @@', '-broken', '+fixed',
    'diff --git a/added.txt b/added.txt', 'new file mode 100644',
    '--- /dev/null', '+++ b/added.txt', '@@ -0,0 +1 @@', '+new file',
    'diff --git a/obsolete.txt b/obsolete.txt', 'deleted file mode 100644',
    '--- a/obsolete.txt', '+++ /dev/null', '@@ -1 +0,0 @@', '-obsolete', '',
  ].join('\n');
  fs.writeFileSync(path.join(bin, 'codex'), [
    '#!/usr/bin/env node',
    'const fs = require("node:fs");',
    'const args = process.argv.slice(2);',
    'if (args[0] === "login") { console.log("Logged in using ChatGPT"); process.exit(0); }',
    'const input = fs.readFileSync(0,"utf8");',
    'fs.appendFileSync(process.env.CALLS_FILE,"called\\n");',
    'fs.writeFileSync(process.env.CALLS_FILE+".codex",JSON.stringify({args,input}));',
    'const output = args[args.indexOf("--output-last-message")+1];',
    'fs.writeFileSync(output,JSON.stringify({patch:' + JSON.stringify(patch) + '}));',
    'console.log(JSON.stringify({type:"turn.completed",usage:{input_tokens:100,output_tokens:20}}));',
  ].join('\n'), { mode: 0o755 });
}

function runOrchestrator(options: string[] = [], agent = 'claude'): SpawnSyncReturns<string> {
  return spawnSync(
    'bash',
    [orchestrator, 'bash check.sh', '--max-retries', '1', ...options],
    {
      cwd: repository,
      encoding: 'utf8',
      timeout: 15_000,
      env: {
        ...process.env,
        PATH: bin + path.delimiter + process.env.PATH,
        AGENT_CLI: agent,
        CODEX_BIN: path.join(bin, 'codex'),
        CALLS_FILE: callsFile,
        ANTHROPIC_API_KEY: '',
      },
    },
  );
}

function suggestions(): string[] {
  return fs.readdirSync(path.join(repository, '.claude/heal-failures'));
}

beforeEach(() => {
  fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'finscout-ci-'));
  repository = path.join(fixture, 'repository');
  bin = path.join(fixture, 'bin');
  callsFile = path.join(fixture, 'calls');
  fs.mkdirSync(repository);
  fs.mkdirSync(bin);

  git('init', '--quiet');
  git('config', 'user.name', 'CI Test');
  git('config', 'user.email', 'ci-test@example.com');
  fs.writeFileSync(path.join(repository, '.gitignore'), '.claude/\n');
  fs.writeFileSync(path.join(repository, 'source.txt'), 'broken\n');
  fs.writeFileSync(path.join(repository, 'obsolete.txt'), 'obsolete\n');
  fs.writeFileSync(
    path.join(repository, 'check.sh'),
    '[[ "$(cat source.txt)" == fixed ]] || exit 7\n',
  );
  git('add', '.');
  git('commit', '--quiet', '-m', 'Initial fixture');

  writeExecutable('gh', 'printf "called" > "$CALLS_FILE.gh"\n');
});

afterEach(() => {
  fs.rmSync(fixture, { recursive: true, force: true });
});

test('a successful command needs no agent or API key', () => {
  fs.writeFileSync(path.join(repository, 'source.txt'), 'fixed\n');

  const result = runOrchestrator(['--suggest-only'], 'unavailable-agent-for-ci-test');

  expect(result.error).toBeUndefined();
  expect(result.status).toBe(0);
  expect(suggestions()).toEqual([]);
});

test.each(['claude', 'codex'])('a validated %s suggestion keeps the original exit code and creates an applicable patch', (agent) => {
  const originalCommit = git('rev-parse', 'HEAD');
  if (agent === 'codex') writeCodexExecutable();
  else writeExecutable(agent, [
    'printf "called\\n" >> "$CALLS_FILE"',
    'printf "fixed\\n" > source.txt',
    'printf "new file\\n" > added.txt',
    'rm obsolete.txt',
    'git add source.txt',
    '',
  ].join('\n'));

  const result = runOrchestrator(['--suggest-only'], agent);

  expect(result.error).toBeUndefined();
  expect(result.status).toBe(7);
  expect(git('rev-parse', 'HEAD')).toBe(originalCommit);
  expect(git('diff', '--cached', '--name-only')).toBe(agent === 'claude' ? 'source.txt' : '');
  if (agent === 'codex') {
    const request = JSON.parse(fs.readFileSync(callsFile + '.codex', 'utf8'));
    expect(request.args).toEqual(expect.arrayContaining([
      'forced_login_method="chatgpt"', 'features.shell_tool=false',
    ]));
    expect(request.input).toContain('broken');
  }
  const patchName = suggestions().find((name) => name.endsWith('.patch'))!;
  const patch = fs.readFileSync(path.join(repository, '.claude/heal-failures', patchName), 'utf8');
  expect(patch).toContain('diff --git a/added.txt b/added.txt');
  expect(patch).toContain('deleted file mode');
  expect(patch).toContain('-broken\n+fixed');
  expect(patch).not.toContain('.claude/');
  expect(fs.existsSync(callsFile + '.gh')).toBe(false);

  const patchFile = path.join(fixture, 'suggestion.patch');
  fs.writeFileSync(patchFile, patch);
  git('reset', '--hard', originalCommit);
  git('clean', '-fd');
  git('apply', '--check', patchFile);
  git('apply', patchFile);
  git('add', '.');
  git('commit', '--quiet', '-m', 'Apply suggested fix');

  expect(runOrchestrator(['--suggest-only']).status).toBe(0);
  expect(git('rev-parse', 'HEAD')).not.toBe(originalCommit);
  expect(fs.readFileSync(callsFile, 'utf8')).toBe('called\n');
});

test('an unsuccessful suggestion preserves the original failure and saves partial changes', () => {
  writeExecutable('claude', 'printf "partial change\\n" > added.txt\n');
  const originalCommit = git('rev-parse', 'HEAD');

  const result = runOrchestrator(['--suggest-only']);

  expect(result.error).toBeUndefined();
  expect(result.status).toBe(7);
  expect(git('rev-parse', 'HEAD')).toBe(originalCommit);
  const files = suggestions();
  expect(files.some((name) => name.startsWith('escalation_'))).toBe(true);
  const patchName = files.find((name) => name.endsWith('.patch'))!;
  expect(fs.readFileSync(path.join(repository, '.claude/heal-failures', patchName), 'utf8'))
    .toContain('+partial change');
  expect(fs.existsSync(callsFile + '.gh')).toBe(false);
});

test('an unavailable agent preserves the original failure in suggestion mode', () => {
  const result = runOrchestrator(['--suggest-only'], 'unavailable-agent-for-ci-test');

  expect(result.error).toBeUndefined();
  expect(result.status).toBe(7);
  expect(suggestions()).toEqual([]);
});

test('a fix on a later attempt still preserves the first failure', () => {
  writeExecutable('claude', [
    'if [[ -f "$CALLS_FILE" ]]; then printf "fixed\\n" > source.txt; fi',
    'printf "called\\n" >> "$CALLS_FILE"',
    '',
  ].join('\n'));

  const result = runOrchestrator(['--suggest-only', '--max-retries', '2']);

  expect(result.error).toBeUndefined();
  expect(result.status).toBe(7);
  expect(fs.readFileSync(callsFile, 'utf8')).toBe('called\ncalled\n');
  expect(suggestions().some((name) => name.endsWith('.patch'))).toBe(true);
});

test('local healing retains its existing automatic commit behavior', () => {
  const originalCommit = git('rev-parse', 'HEAD');
  writeExecutable('claude', 'printf "fixed\\n" > source.txt\n');

  const result = runOrchestrator();

  expect(result.error).toBeUndefined();
  expect(result.status).toBe(0);
  expect(git('rev-parse', 'HEAD')).not.toBe(originalCommit);
  expect(git('status', '--porcelain')).toBe('');
});

test.each([
  ['', 0, 'run lint\nrun test\nrun build\n'],
  ['test', 1, 'run lint\nrun test\n'],
])('quality gates run without AI credentials and propagate failures (%s)', (failGate, status, calls) => {
  writeExecutable('npm', [
    'printf "%s\\n" "$*" >> "$CALLS_FILE"',
    'if [[ "$2" == "$FAIL_GATE" ]]; then exit 3; fi',
    '',
  ].join('\n'));

  const result = spawnSync('bash', [qualityGate], {
    cwd: repository,
    encoding: 'utf8',
    timeout: 15_000,
    env: {
      ...process.env,
      PATH: bin + path.delimiter + process.env.PATH,
      CALLS_FILE: callsFile,
      FAIL_GATE: failGate,
      ANTHROPIC_API_KEY: '',
    },
  });

  expect(result.error).toBeUndefined();
  expect(result.status).toBe(status);
  expect(fs.readFileSync(callsFile, 'utf8')).toBe(calls);
});
