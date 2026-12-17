'use strict';
/**
 * primary-guard-hook-entry.test
 *
 * The combined PreToolUse hook must refuse everything the two hooks it replaces refused, as
 * one process. The wiring is checked too: a config that names neither the combined hook nor
 * both originals would drop a guard without any test going red.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const HOOK = path.join(__dirname, 'primary-guard-hook-entry.cjs');

/** Run the hook as the agent CLIs do: the payload on stdin, the verdict on stdout. */
function run(payload, raw) {
  const logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-entry-'));
  const res = spawnSync(process.execPath, [HOOK], {
    input: raw ?? JSON.stringify(payload),
    encoding: 'utf8',
    env: { ...process.env, RAPITAS_GUARD_LOG_DIR: logDir, CLAUDE_PROJECT_DIR: '' },
  });
  const incidents = fs.readdirSync(logDir).flatMap((f) =>
    fs
      .readFileSync(path.join(logDir, f), 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l)),
  );
  fs.rmSync(logDir, { recursive: true, force: true });
  return { ...res, incidents };
}

const verdict = (res) => (res.stdout ? JSON.parse(res.stdout).hookSpecificOutput : null);

test('a verification command behind a pipe is denied by the verification check', () => {
  const res = run({ tool_name: 'Bash', tool_input: { command: 'bun test | tail -5' } });
  assert.equal(res.status, 0);
  assert.equal(verdict(res).permissionDecision, 'deny');
  assert.match(verdict(res).permissionDecisionReason, /Verification command rejected/);
});

test('a process kill is denied by the primary guard, and the incident is recorded', () => {
  const res = run({
    tool_name: 'PowerShell',
    tool_input: { command: 'Stop-Process -Name bun -Force' },
    cwd: 'C:/x/.worktrees/task-12-a',
  });
  assert.equal(verdict(res).permissionDecision, 'deny');
  assert.match(verdict(res).permissionDecisionReason, /never stop\/kill processes/);
  assert.equal(res.incidents.length, 1);
  assert.equal(res.incidents[0].kind, 'process_kill');
  assert.equal('_kind' in JSON.parse(res.stdout), false);
});

test('a package install is denied by the primary guard', () => {
  const res = run({ tool_name: 'Bash', tool_input: { command: 'pnpm install' } });
  assert.equal(verdict(res).permissionDecision, 'deny');
});

test('an ordinary command passes with no output', () => {
  const res = run({ tool_name: 'Bash', tool_input: { command: 'git status --short' } });
  assert.equal(res.status, 0);
  assert.equal(res.stdout, '');
  assert.equal(res.incidents.length, 0);
});

test('a tool that is not a shell passes', () => {
  const res = run({ tool_name: 'Read', tool_input: { file_path: 'a.ts' } });
  assert.equal(res.status, 0);
  assert.equal(res.stdout, '');
});

test('unreadable input stops the tool call, as the verification hook did', () => {
  const res = run(null, '{not json');
  assert.equal(res.status, 2);
  assert.match(res.stderr, /invalid input/);
});

test('the combined hook loads both checks', () => {
  const src = fs.readFileSync(HOOK, 'utf8');
  assert.match(src, /require\('\.\/verification-command-hook\.cjs'\)/);
  assert.match(src, /require\('\.\/primary-guard-hook\.cjs'\)/);
});

const settings = () =>
  JSON.parse(fs.readFileSync(path.join(__dirname, '..', '.claude/settings.json'), 'utf8'))
    .hooks.PreToolUse.filter((e) => /Bash/.test(e.matcher) && /PowerShell/.test(e.matcher))
    .flatMap((e) => e.hooks)
    .map((h) => h.command);

test('.claude/settings.json still runs both checks before every shell call', () => {
  const commands = settings();
  const combined = commands.some((c) => c.includes('scripts/primary-guard-hook-entry.cjs'));
  const both =
    commands.some((c) => c.includes('scripts/verification-command-hook.cjs')) &&
    commands.some((c) => c.includes('scripts/primary-guard-hook.cjs'));
  assert.ok(combined || both, 'no guard is wired: ' + commands.join(' ; '));
});

test('.claude/settings.json starts one process per shell call, not two', () => {
  // Each entry is one process start, and on Windows Codex adds a PowerShell around it.
  assert.equal(settings().length, 1);
});
