/**
 * worktree-command-wrapper.test
 *
 * Every implementer and verifier prompt tells the agent to verify through
 * `node scripts/run-checked.cjs` — the only thing that prints a heartbeat every
 * 30s. That script ships with rapitas and is absent from a generated project,
 * where Claude Code's ~301s no-output kill then truncates the agent mid-write.
 * These tests pin the provisioning and, just as importantly, that the copy can
 * never be committed into the generated app's repository.
 */

import { describe, expect, test, beforeEach, afterEach, mock } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const warnCalls: unknown[][] = [];
mock.module('../../../../../config/logger', () => ({
  createLogger: () => ({
    info: () => {},
    warn: (...args: unknown[]) => {
      warnCalls.push(args);
    },
    error: () => {},
    debug: () => {},
  }),
}));

const {
  ensureRunCheckedWrapper,
  defaultWrapperSource,
  WRAPPER_RELATIVE_PATH,
  VERIFICATION_LOGS_PATTERN,
  WORKFLOW_ARTIFACT_PATTERNS,
} = await import('./worktree-command-wrapper');

let root: string;
let source: string;

beforeEach(() => {
  warnCalls.length = 0;
  root = mkdtempSync(join(tmpdir(), 'wcw-'));
  source = join(root, 'rapitas-scripts', 'run-checked.cjs');
  mkdirSync(join(root, 'rapitas-scripts'), { recursive: true });
  writeFileSync(source, '// heartbeat wrapper\n', 'utf8');
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** A main checkout: `.git` is a directory. */
function makeRepo(name: string): string {
  const repo = join(root, name);
  mkdirSync(join(repo, '.git', 'info'), { recursive: true });
  return repo;
}

/** A linked worktree: `.git` is a file pointing into <common>/worktrees/<name>. */
function makeWorktree(repo: string, name: string): string {
  const wt = join(repo, '.worktrees', name);
  mkdirSync(wt, { recursive: true });
  writeFileSync(join(wt, '.git'), `gitdir: ${join(repo, '.git', 'worktrees', name)}\n`, 'utf8');
  return wt;
}

describe('ensureRunCheckedWrapper', () => {
  test('copies the wrapper into a worktree that lacks it', async () => {
    const wt = makeWorktree(makeRepo('temporaid'), 'task-1183');

    expect(await ensureRunCheckedWrapper(wt, source)).toBe('copied');
    expect(readFileSync(join(wt, WRAPPER_RELATIVE_PATH), 'utf8')).toBe(
      '/* eslint-disable */\n// heartbeat wrapper\n',
    );
  });

  // 2026-11-23: TempoRaid task 1347's `pnpm lint` failed with 4 errors, all in
  // the copied wrapper (`require()` in an ESM project). The project's lint was
  // judging rapitas's tooling, and the implementer had to stop and ask.
  test("keeps the project's lint off the copy, after a shebang line", async () => {
    writeFileSync(source, '#!/usr/bin/env node\nconst x = require("x");\n', 'utf8');
    const wt = makeWorktree(makeRepo('esm-project'), 'task-1347');

    await ensureRunCheckedWrapper(wt, source);
    expect(readFileSync(join(wt, WRAPPER_RELATIVE_PATH), 'utf8')).toBe(
      '#!/usr/bin/env node\n/* eslint-disable */\nconst x = require("x");\n',
    );
  });

  test('never overwrites a project that already has one', async () => {
    // A project that grows its own wrapper owns that path: replacing it would
    // change what the project's CI and contributors run.
    const wt = makeWorktree(makeRepo('own-wrapper'), 'task-1');
    mkdirSync(join(wt, 'scripts'), { recursive: true });
    writeFileSync(join(wt, WRAPPER_RELATIVE_PATH), '// the project own\n', 'utf8');

    expect(await ensureRunCheckedWrapper(wt, source)).toBe('present');
    expect(readFileSync(join(wt, WRAPPER_RELATIVE_PATH), 'utf8')).toBe('// the project own\n');
  });

  test('reports a missing source instead of creating an empty file', async () => {
    const wt = makeWorktree(makeRepo('no-source'), 'task-1');

    expect(await ensureRunCheckedWrapper(wt, join(root, 'absent.cjs'))).toBe('source-missing');
    expect(existsSync(join(wt, WRAPPER_RELATIVE_PATH))).toBe(false);
  });

  test("adds the wrapper to the repository's local exclude list", async () => {
    const repo = makeRepo('excluded');
    await ensureRunCheckedWrapper(makeWorktree(repo, 'task-1'), source);

    // `git add .` must not be able to carry rapitas's tooling into the app repo.
    const exclude = readFileSync(join(repo, '.git', 'info', 'exclude'), 'utf8');
    expect(exclude.split(/\r?\n/)).toContain(WRAPPER_RELATIVE_PATH);
  });

  // Task 1511 (2026-11-21) merged a trendline PR whose only file was a
  // `.verification-logs/*.log` the wrapper had written.
  test('excludes the logs the wrapper writes', async () => {
    const repo = makeRepo('logs');
    await ensureRunCheckedWrapper(makeWorktree(repo, 'task-1'), source);

    const exclude = readFileSync(join(repo, '.git', 'info', 'exclude'), 'utf8');
    expect(exclude.split(/\r?\n/)).toContain(VERIFICATION_LOGS_PATTERN);
  });

  test('excludes the logs even when the worktree already has a wrapper', async () => {
    const repo = makeRepo('logs-present');
    const wt = makeWorktree(repo, 'task-1');
    mkdirSync(join(wt, 'scripts'), { recursive: true });
    writeFileSync(join(wt, WRAPPER_RELATIVE_PATH), '// copied earlier\n', 'utf8');

    expect(await ensureRunCheckedWrapper(wt, source)).toBe('present');
    const exclude = readFileSync(join(repo, '.git', 'info', 'exclude'), 'utf8');
    expect(exclude.split(/\r?\n/)).toContain(VERIFICATION_LOGS_PATTERN);
  });

  // Task 1512 (2026-11-21) committed question.md at the repository root; the
  // workflow artifacts belong in the database, never in the project.
  test('excludes workflow artifacts written at the repository root', async () => {
    const repo = makeRepo('artifacts');
    await ensureRunCheckedWrapper(makeWorktree(repo, 'task-1'), source);

    const lines = readFileSync(join(repo, '.git', 'info', 'exclude'), 'utf8').split(/\r?\n/);
    for (const pattern of WORKFLOW_ARTIFACT_PATTERNS) expect(lines).toContain(pattern);
    expect(WORKFLOW_ARTIFACT_PATTERNS).toContain('/question.md');
  });

  test('still provisions the wrapper when the exclude file cannot be resolved', async () => {
    // No `.git` at all: the wrapper is what the agent needs, and losing the
    // exclude only means `git status` shows it.
    const wt = join(root, 'bare');
    mkdirSync(wt, { recursive: true });

    expect(await ensureRunCheckedWrapper(wt, source)).toBe('copied');
    expect(existsSync(join(wt, WRAPPER_RELATIVE_PATH))).toBe(true);
  });
});

describe('ensureRunCheckedWrapper dependencies', () => {
  const DEP = 'scripts/lib/dep.cjs';

  /** A wrapper with a chain of requires: body → lib/dep.cjs → lib/leaf.cjs. */
  const withDependencies = () => {
    mkdirSync(join(root, 'rapitas-scripts', 'lib'), { recursive: true });
    writeFileSync(source, "require('./lib/dep.cjs');\n", 'utf8');
    writeFileSync(join(root, 'rapitas-scripts/lib/dep.cjs'), 'require("./leaf.cjs");\n', 'utf8');
    writeFileSync(join(root, 'rapitas-scripts/lib/leaf.cjs'), '// leaf\n', 'utf8');
  };
  const excludeLines = (repo: string) =>
    readFileSync(join(repo, '.git', 'info', 'exclude'), 'utf8').split(/\r?\n/);

  test('the placed wrapper starts and keeps the exit code', async () => {
    const wt = makeWorktree(makeRepo('real'), 'task-1');
    await ensureRunCheckedWrapper(wt, defaultWrapperSource(import.meta.dir));

    const result = spawnSync('node', [WRAPPER_RELATIVE_PATH, '--', 'node -e "process.exit(3)"'], {
      cwd: wt,
      encoding: 'utf8',
      env: { ...process.env, RAPITAS_KILL_AUDIT_DIR: join(root, 'audit') },
    });

    expect(result.stderr).not.toContain('MODULE_NOT_FOUND');
    expect(result.status).toBe(3);
  }, 60_000);

  test('excludes every placed dependency with forward slashes', async () => {
    withDependencies();
    const repo = makeRepo('slashes');
    await ensureRunCheckedWrapper(makeWorktree(repo, 'task-1'), source);

    expect(excludeLines(repo)).toContain(DEP);
    expect(excludeLines(repo)).toContain('scripts/lib/leaf.cjs');
  });

  test('skips a dependency missing from the source', async () => {
    withDependencies();
    rmSync(join(root, 'rapitas-scripts/lib/leaf.cjs'));
    const wt = makeWorktree(makeRepo('missing'), 'task-1');

    expect(await ensureRunCheckedWrapper(wt, source)).toBe('copied');
    expect(existsSync(join(wt, DEP))).toBe(true);
    expect(existsSync(join(wt, 'scripts/lib/leaf.cjs'))).toBe(false);
    expect(warnCalls.length).toBeGreaterThan(0);
  });

  test('re-registers copies left out of the exclude list', async () => {
    withDependencies();
    const repo = makeRepo('crashed');
    const wt = makeWorktree(repo, 'task-1');
    await ensureRunCheckedWrapper(wt, source);
    rmSync(join(repo, '.git', 'info', 'exclude'));

    expect(await ensureRunCheckedWrapper(wt, source)).toBe('present');
    expect(excludeLines(repo)).toContain(WRAPPER_RELATIVE_PATH);
    expect(excludeLines(repo)).toContain(DEP);
    expect(warnCalls).toEqual([]);
  });

  test("adds no dependencies beside a project's own wrapper", async () => {
    withDependencies();
    const wt = makeWorktree(makeRepo('own'), 'task-1');
    mkdirSync(join(wt, 'scripts'), { recursive: true });
    writeFileSync(join(wt, WRAPPER_RELATIVE_PATH), '// the project own\n', 'utf8');

    expect(await ensureRunCheckedWrapper(wt, source)).toBe('present');
    expect(existsSync(join(wt, DEP))).toBe(false);
  });

  test('warns instead of throwing when a dependency cannot be written', async () => {
    withDependencies();
    const wt = makeWorktree(makeRepo('blocked'), 'task-1');
    mkdirSync(join(wt, 'scripts'), { recursive: true });
    writeFileSync(join(wt, 'scripts/lib'), 'a file where a directory is needed', 'utf8');

    expect(await ensureRunCheckedWrapper(wt, source)).toBe('copied');
    expect(warnCalls.some((c) => JSON.stringify(c).includes('dep.cjs'))).toBe(true);
  });

  test('two concurrent calls both succeed', async () => {
    withDependencies();
    const wt = makeWorktree(makeRepo('twice'), 'task-1');

    const results = await Promise.all([
      ensureRunCheckedWrapper(wt, source),
      ensureRunCheckedWrapper(wt, source),
    ]);

    expect(results).toContain('copied');
    expect(readFileSync(join(wt, DEP), 'utf8')).toBe(
      '/* eslint-disable */\nrequire("./leaf.cjs");\n',
    );
    expect(existsSync(join(wt, 'scripts/lib/leaf.cjs'))).toBe(true);
  });
});

describe('defaultWrapperSource', () => {
  test("resolves rapitas's own wrapper from this module's directory", () => {
    // Pinned so a future folder move cannot silently stop provisioning: the
    // function would start returning a path that does not exist and every
    // generated project would quietly lose its heartbeat again.
    // NOTE: Was `toEndWith('/rapitas/scripts/run-checked.cjs')`, which named the
    // checkout's DIRECTORY: green in CI (/rapitas/rapitas/), red in every task
    // worktree (/.worktrees/<task>/). The repo root's name is not the contract;
    // the file existing at <root>/scripts is (#1345).
    const source = defaultWrapperSource(import.meta.dir);
    expect(source.replace(/\\/g, '/')).toEndWith('/scripts/run-checked.cjs');
    expect(source.replace(/\\/g, '/')).not.toContain('/rapitas-backend/');
    expect(existsSync(source)).toBe(true);
  });
});
