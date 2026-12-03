/**
 * auto-merge-required-workflows gh wiring test
 *
 * Runs checkRequiredWorkflows with its PRODUCTION deps against a fake child_process
 * executor, so the `gh` command strings and response shapes are proven to reach the
 * verdict (task 1730). Never touches GitHub, the backend, or ports 3000/3001.
 */
import { describe, it, expect, mock, beforeEach, afterAll } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const SHA = 'e4fbd0d';
const commands: string[] = [];
let respond: (cmd: string) => string | Error;

const execMock = mock(
  (
    cmd: string,
    _opts: unknown,
    callback: (err: Error | null, result?: { stdout: string; stderr: string }) => void,
  ) => {
    commands.push(cmd);
    const result = respond(cmd);
    if (result instanceof Error) callback(result);
    else callback(null, { stdout: result, stderr: '' });
  },
);

// NOTE: mock.module is process-global; mirror exec AND execFile under both specifiers.
mock.module('child_process', () => ({ exec: execMock, execFile: mock(() => {}) }));
mock.module('node:child_process', () => ({ exec: execMock, execFile: mock(() => {}) }));
mock.module('../../config/logger', () => ({
  createLogger: () => ({
    info: mock(() => {}),
    warn: mock(() => {}),
    error: mock(() => {}),
    debug: mock(() => {}),
  }),
}));

const { checkRequiredWorkflows } = await import('./auto-merge-required-workflows');

const FILE_SIZE_JOB = 'Enforce per-file line limits (with ratchet baseline)';
const JOBS = [
  'Lint Code',
  'Check Frontend',
  'Check Rust Code',
  'Check Rust Code (Windows)',
  'Test Backend',
  'Test SQLite Compatible Suite',
  'Route Regression',
  'Frozen Install Verification',
  FILE_SIZE_JOB,
];
const BLOCKING = new Set(JOBS);

const cwd = mkdtempSync(path.join(tmpdir(), 'rapitas-gh-wiring-'));
mkdirSync(path.join(cwd, '.github', 'workflows'), { recursive: true });
writeFileSync(
  path.join(cwd, '.github', 'workflows', 'file-size.yml'),
  'on:\n  pull_request:\n  workflow_dispatch:\njobs: {}\n',
);
writeFileSync(
  path.join(cwd, '.github', 'workflows', 'test-lint.yml'),
  'on:\n  pull_request:\njobs: {}\n',
);
afterAll(() => rmSync(cwd, { recursive: true, force: true }));

const checkRunsJson = JSON.stringify({
  total_count: JOBS.length,
  check_runs: JOBS.map((name) => ({
    name,
    status: 'completed',
    conclusion: 'success',
    app: { slug: 'github-actions' },
  })),
});

/** Fake gh: any unexpected command is an error, so nothing can reach real GitHub. */
function fakeGh(overrides: { list?: string | Error; checks: string | Error }) {
  return (cmd: string): string | Error => {
    if (cmd.includes(' pr view ')) {
      return JSON.stringify({ headRefOid: SHA, headRefName: 'feature/x' });
    }
    if (cmd.includes(' run list ')) return overrides.list ?? '[]';
    if (cmd.includes('/check-runs')) return overrides.checks;
    if (cmd.includes(' workflow run ')) return '';
    return new Error(`unexpected command: ${cmd}`);
  };
}

const count = (part: string): number => commands.filter((c) => c.includes(part)).length;

beforeEach(() => {
  commands.length = 0;
});

describe('checkRequiredWorkflows with the production gh deps', () => {
  it('completes from the commit check-runs when the run list is empty', async () => {
    respond = fakeGh({ checks: checkRunsJson });
    const r = await checkRequiredWorkflows(cwd, 201, undefined, BLOCKING);
    expect(r).toEqual({ complete: true, waiting: [] });
    expect(count(' pr view 201 ')).toBe(1);
    expect(count(' run list ')).toBe(2);
    expect(count('/check-runs')).toBe(1);
    expect(count(' workflow run ')).toBe(0);
    expect(commands.find((c) => c.includes('/check-runs'))).toContain(
      ` api "repos/{owner}/{repo}/commits/${SHA}/check-runs?per_page=100"`,
    );
  });

  it('completes from the check-runs when the run list cannot be read', async () => {
    respond = fakeGh({ list: new Error('HTTP 502'), checks: checkRunsJson });
    const r = await checkRequiredWorkflows(cwd, 202, undefined, BLOCKING);
    expect(r.complete).toBe(true);
  });

  it('waits and dispatches only the dispatchable workflow when check-runs fail', async () => {
    respond = fakeGh({ checks: new Error('HTTP 500') });
    const r = await checkRequiredWorkflows(cwd, 203, undefined, BLOCKING);
    expect(r.complete).toBe(false);
    expect(r.waiting).toEqual([
      'file-size.yml',
      'test-lint.yml (not dispatched: no workflow_dispatch trigger)',
    ]);
    expect(count(' workflow run ')).toBe(1);
    expect(count(' workflow run file-size.yml ')).toBe(1);
  });

  it('treats a truncated check-runs page as unreadable', async () => {
    const truncated = JSON.stringify({ ...JSON.parse(checkRunsJson), total_count: 101 });
    respond = fakeGh({ checks: truncated });
    const r = await checkRequiredWorkflows(cwd, 204, undefined, BLOCKING);
    expect(r.complete).toBe(false);
  });

  it('does not dispatch a workflow whose definition cannot be read', async () => {
    const broken = mkdtempSync(path.join(tmpdir(), 'rapitas-gh-wiring-broken-'));
    // A directory in place of the YAML exists but cannot be read as a file.
    mkdirSync(path.join(broken, '.github', 'workflows', 'test-lint.yml'), { recursive: true });
    respond = fakeGh({ checks: new Error('HTTP 500') });
    try {
      const r = await checkRequiredWorkflows(broken, 206, undefined, BLOCKING);
      expect(r.complete).toBe(false);
      expect(r.waiting).toEqual(['test-lint.yml (not dispatched: no workflow_dispatch trigger)']);
      expect(count(' workflow run ')).toBe(0);
    } finally {
      rmSync(broken, { recursive: true, force: true });
    }
  });

  it('does not dispatch when workflow_dispatch only appears as a nested value', async () => {
    const nested = mkdtempSync(path.join(tmpdir(), 'rapitas-gh-wiring-nested-'));
    mkdirSync(path.join(nested, '.github', 'workflows'), { recursive: true });
    writeFileSync(
      path.join(nested, '.github', 'workflows', 'test-lint.yml'),
      'on: {push: {branches: [workflow_dispatch]}}\njobs: {}\n',
    );
    respond = fakeGh({ checks: new Error('HTTP 500') });
    try {
      const r = await checkRequiredWorkflows(nested, 207, undefined, BLOCKING);
      expect(r.complete).toBe(false);
      expect(r.waiting).toEqual(['test-lint.yml (not dispatched: no workflow_dispatch trigger)']);
      expect(count(' workflow run ')).toBe(0);
    } finally {
      rmSync(nested, { recursive: true, force: true });
    }
  });

  it('stays unfinished when neither the list nor the check-runs can be read', async () => {
    respond = fakeGh({ list: new Error('HTTP 502'), checks: new Error('HTTP 502') });
    const r = await checkRequiredWorkflows(cwd, 205, undefined, BLOCKING);
    expect(r.complete).toBe(false);
    expect(count(' workflow run ')).toBe(0);
  });
});
