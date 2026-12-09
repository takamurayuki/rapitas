/**
 * manifest-merge.git.test.ts
 *
 * Pins, with a real git binary and throwaway repositories, that two tasks each
 * appending one line to a gate list (ci-gate-tests.txt and friends) both keep
 * their line when the later one pulls the base in via `syncBaseIntoBranch`.
 * Not responsible for server-side merges: GitHub ignores `.gitattributes`.
 */
import { describe, test, expect, beforeEach, afterEach, setDefaultTimeout } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { syncBaseIntoBranch } from '../pre-pr-base-sync';

// NOTE: Measured on Windows under load: 8 cases took 96s on a quiet run and 203s on a busy one,
// so the 5s default and a 60s cap both flaked. A timeout also left git running while afterEach
// deleted its directory (EBUSY), so the cap is generous and each git call is bounded separately.
const TEST_TIMEOUT_MS = 180_000;
const GIT_TIMEOUT_MS = 30_000;
setDefaultTimeout(TEST_TIMEOUT_MS);

const LIST = 'scripts/gate-tests.txt';
const REAL_LISTS = [
  'rapitas-backend/scripts/ci-gate-tests.txt',
  'rapitas-backend/scripts/sqlite-compat-tests.txt',
  'rapitas-backend/scripts/route-regression-tests.txt',
  'rapitas-frontend/scripts/ci-gate-tests.txt',
];
const BASE_LINES = Array.from({ length: 10 }, (_, i) => `tests/base-${i}.test.ts`);

let root: string;

/** Run real git in a cwd with a fixed identity; never reads global config. */
function git(cwd: string, args: string[]): string {
  return execFileSync(
    'git',
    [
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@example.com',
      '-c',
      'core.autocrlf=false',
      // Throwaway repos need no durability; fsync and fsmonitor only add Windows latency and locks.
      '-c',
      'core.fsync=none',
      '-c',
      'gc.auto=0',
      '-c',
      'core.fsmonitor=false',
      ...args,
    ],
    { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: GIT_TIMEOUT_MS },
  ).trim();
}

/** Write the list with the given lines (LF) in a clone. */
function writeList(cwd: string, lines: string[]): void {
  writeFileSync(join(cwd, LIST), lines.join('\n') + '\n', 'utf8');
}

function readList(cwd: string): string[] {
  return readFileSync(join(cwd, LIST), 'utf8').split('\n').filter(Boolean);
}

/** Commit `lines` as the list content on the current branch of a clone. */
function commitList(cwd: string, lines: string[], msg: string): void {
  writeList(cwd, lines);
  git(cwd, ['add', '-A']);
  git(cwd, ['commit', '-m', msg]);
}

/** Build origin (bare) + a seed clone with base list; returns clone factory. */
function setup(withAttributes: boolean): { origin: string; clone: (name: string) => string } {
  const origin = join(root, 'origin.git');
  git(root, ['init', '--bare', '-b', 'develop', origin]);
  const seed = join(root, 'seed');
  git(root, ['clone', origin, seed]);
  git(seed, ['checkout', '-b', 'develop']);
  git(seed, ['config', 'core.autocrlf', 'false']);
  mkdirSync(join(seed, 'scripts'));
  writeList(seed, BASE_LINES);
  if (withAttributes) writeFileSync(join(seed, '.gitattributes'), `${LIST} merge=union\n`);
  git(seed, ['add', '-A']);
  git(seed, ['commit', '-m', 'base']);
  git(seed, ['push', 'origin', 'develop']);
  return {
    origin,
    clone: (name) => {
      const dir = join(root, name);
      git(root, ['clone', '-b', 'develop', origin, dir]);
      git(dir, ['config', 'core.autocrlf', 'false']);
      return dir;
    },
  };
}

/** Task `a` lands on origin/develop; task `b` (branched earlier) then syncs. */
async function race(withAttributes: boolean, edit: (lines: string[], who: 'a' | 'b') => string[]) {
  const { clone } = setup(withAttributes);
  const taskB = clone('task-b');
  git(taskB, ['checkout', '-b', 'feature/b']);
  const taskA = clone('task-a');
  commitList(taskA, edit(BASE_LINES, 'a'), 'task a adds its line');
  git(taskA, ['push', 'origin', 'develop']);
  commitList(taskB, edit(BASE_LINES, 'b'), 'task b adds its line');
  let auxCalls = 0;
  const result = await syncBaseIntoBranch({
    gitCwd: taskB,
    baseBranch: 'develop',
    taskId: 1813,
    deps: {
      runGit: async (args, cwd) => git(cwd, args),
      resolveConflicts: async () => {
        auxCalls++;
        return false;
      },
      runVerify: async () => true,
    },
  });
  return { taskB, result, auxCalls };
}

const insertAt = (lines: string[], at: number, line: string) => [
  ...lines.slice(0, at),
  line,
  ...lines.slice(at),
];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'manifest-merge-'));
});
afterEach(() => {
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch (err) {
    // The OS temp cleaner reclaims it; a locked scratch dir must not fail a merge assertion.
    console.warn('manifest-merge test: could not remove scratch dir', err);
  }
});

describe('manifest merge=union via syncBaseIntoBranch (real git)', () => {
  test('distant insertions (top vs bottom) keep both lines', async () => {
    const { taskB, result, auxCalls } = await race(true, (l, who) =>
      who === 'a' ? insertAt(l, 0, 'tests/a.test.ts') : [...l, 'tests/b.test.ts'],
    );
    expect(result.status).toBe('clean');
    expect(auxCalls).toBe(0);
    expect(readList(taskB)).toEqual(expect.arrayContaining(['tests/a.test.ts', 'tests/b.test.ts']));
  });

  test('adjacent insertions at the same spot keep both lines without the aux AI', async () => {
    const { taskB, result, auxCalls } = await race(true, (l, who) =>
      insertAt(l, 5, who === 'a' ? 'tests/a.test.ts' : 'tests/b.test.ts'),
    );
    expect(result.conflicts).toEqual([]);
    expect(auxCalls).toBe(0);
    const lines = readList(taskB);
    expect(lines).toEqual(expect.arrayContaining(['tests/a.test.ts', 'tests/b.test.ts']));
    expect(lines.length).toBe(BASE_LINES.length + 2);
  });

  test('tail appends from both tasks keep both lines', async () => {
    const { taskB, result, auxCalls } = await race(true, (l, who) => [
      ...l,
      who === 'a' ? 'tests/a.test.ts' : 'tests/b.test.ts',
    ]);
    expect(result.conflicts).toEqual([]);
    expect(auxCalls).toBe(0);
    expect(readList(taskB)).toEqual(expect.arrayContaining(['tests/a.test.ts', 'tests/b.test.ts']));
  });

  test('control: without the attribute the same tail race conflicts', async () => {
    const { result, auxCalls } = await race(false, (l, who) => [
      ...l,
      who === 'a' ? 'tests/a.test.ts' : 'tests/b.test.ts',
    ]);
    expect(result.status).toBe('conflict_unresolved');
    expect(auxCalls).toBe(1);
  });

  test('the same line added by both tasks stays a single line', async () => {
    const { taskB, result } = await race(true, (l) => [...l, 'tests/same.test.ts']);
    // Identical changes on both sides are not a conflict, so union never doubles the line.
    expect(result.conflicts).toEqual([]);
    expect(readList(taskB).filter((x) => x === 'tests/same.test.ts')).toHaveLength(1);
  });

  test('branch cut before the attribute existed: records what git does', async () => {
    const { clone } = setup(false);
    const taskB = clone('task-b');
    git(taskB, ['checkout', '-b', 'feature/b']);
    const taskA = clone('task-a');
    writeFileSync(
      join(taskA, '.gitattributes'),
      `${LIST} merge=union
`,
    );
    commitList(taskA, [...BASE_LINES, 'tests/a.test.ts'], 'task a: attribute + line');
    git(taskA, ['push', 'origin', 'develop']);
    commitList(taskB, [...BASE_LINES, 'tests/b.test.ts'], 'task b adds its line');
    let auxCalls = 0;
    const result = await syncBaseIntoBranch({
      gitCwd: taskB,
      baseBranch: 'develop',
      taskId: 1813,
      deps: {
        runGit: async (args, cwd) => git(cwd, args),
        resolveConflicts: async () => {
          auxCalls++;
          return false;
        },
        runVerify: async () => true,
      },
    });
    // NOTE: git reads the attribute from the branch's own tree, so the first sync of a branch cut
    // before this change still conflicts and falls back to the aux AI (observed, git 2.54).
    expect({ status: result.status, auxCalls }).toEqual({
      status: 'conflict_unresolved',
      auxCalls: 1,
    });
  });

  test('three tasks synced one after another keep every line', async () => {
    const { clone } = setup(true);
    const tasks = ['x', 'y', 'z'].map((n) => {
      const dir = clone(`task-${n}`);
      git(dir, ['checkout', '-b', `feature/${n}`]);
      commitList(dir, [...BASE_LINES, `tests/${n}.test.ts`], `task ${n}`);
      return dir;
    });
    // Land x, then y syncs and lands, then z syncs: each later sync sees the earlier lines.
    const land = async (dir: string) => {
      const r = await syncBaseIntoBranch({
        gitCwd: dir,
        baseBranch: 'develop',
        taskId: 1813,
        deps: {
          runGit: async (args, cwd) => git(cwd, args),
          resolveConflicts: async () => false,
          runVerify: async () => true,
        },
      });
      git(dir, ['push', 'origin', 'HEAD:develop']);
      return r;
    };
    for (const dir of tasks) expect((await land(dir)).conflicts).toEqual([]);
    const final = readList(tasks[2]);
    for (const n of ['x', 'y', 'z']) expect(final).toContain(`tests/${n}.test.ts`);
  });

  test('git itself reports merge=union for all four real gate lists', () => {
    const repoRoot = resolve(__dirname, '../../../..');
    const out = git(repoRoot, ['check-attr', 'merge', '--', ...REAL_LISTS]);
    for (const path of REAL_LISTS) expect(out).toContain(`${path}: merge: union`);
  });
});
