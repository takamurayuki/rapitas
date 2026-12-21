/**
 * rework-line edge tests
 *
 * Merge-authored lines, candidate/window edges, odd paths and the blame
 * batching, all through the production entry `run(argv)` except the
 * root-commit case, which calls the blame reader directly.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { blameFixHunks, parseOldRanges } from './rework-git-blame';
import { run } from './rework-report';
import { loadCommits } from './rework-git';
import { classifyLines } from './rework-line';
import { assignEntries } from './rework-classify';
import type { ReworkReport } from './rework-types';
import { DAY, TempRepo, epoch, lines } from './rework-test-helpers';

const BASE = epoch('2026-01-01T00:00:00Z');
const MERGE_AT = epoch('2026-01-10T12:00:00Z');

let repo: TempRepo;

beforeEach(() => {
  repo = new TempRepo();
  repo.commit('chore: base', { 'README.md': 'base\n' }, BASE);
});
afterEach(() => repo.cleanup());

function report(): ReworkReport {
  const result = run(['--as-of', '2026-04-01', '--ref', 'main', '--repo', repo.dir, '--json']);
  expect(result.stderr).toBe('');
  expect(result.code).toBe(0);
  return JSON.parse(result.stdout) as ReworkReport;
}

function addTask(path = 'src/a.ts', body = lines(10)) {
  return repo.taskMerge(
    'feature/t10-work',
    1,
    [{ message: 'feat: task 10', files: { [path]: body }, at: MERGE_AT - 3600 }],
    MERGE_AT,
  );
}

/** Fix commit dated exactly `commitAt`, merged one minute later. */
function fixAt(
  commitAt: number,
  files: Record<string, string | null>,
  id = 11,
  mergeAt = commitAt + 60,
) {
  return repo.taskMerge(
    `bugfix/t${id}-fix`,
    id,
    [{ message: 'fix: edit', files, at: commitAt }],
    mergeAt,
  ).commits[0];
}

describe('rework-line edges', () => {
  test('scene 9: merge-authored line', () => {
    repo.commit('chore: seed', { 'src/a.ts': lines(10) }, BASE + 100);
    repo.git(['checkout', '-q', '-b', 'feature/t10-work']);
    repo.commit('feat: task', { 'src/a.ts': lines(10, { 5: 'task' }) }, MERGE_AT - 3600);
    repo.git(['checkout', '-q', 'main']);
    repo.commit('chore: other', { 'src/a.ts': lines(10, { 5: 'other' }) }, MERGE_AT - 1800);
    repo.mergeResolved(
      'feature/t10-work',
      'Merge pull request #1 from owner/feature/t10-work',
      { 'src/a.ts': lines(10, { 5: 'resolved' }) },
      MERGE_AT,
    );
    const fix = fixAt(MERGE_AT + DAY, { 'src/a.ts': lines(10, { 5: 'fixed' }) });

    const r = report();
    expect(r.lineTasks.map((t) => t.taskId)).toEqual([10]);
    expect(r.lineTasks[0].evidence).toEqual([{ fixHash: fix, path: 'src/a.ts', ranges: [[5, 5]] }]);
  });

  test('candidate: late entry (b)', () => {
    addTask();
    fixAt(MERGE_AT + 13 * DAY, { 'src/a.ts': lines(10, { 3: 'fixed' }) }, 11, MERGE_AT + 20 * DAY);
    const r = report();
    expect(r.line.count).toBe(1);
    expect(r.wide.count).toBe(0);
  });

  test('candidate: a fix made before the merge is not rework even when merged later (c)', () => {
    repo.git(['checkout', '-q', '-b', 'feature/t10-work']);
    repo.commit('feat: task', { 'src/a.ts': lines(10) }, MERGE_AT - 3600);
    repo.git(['checkout', '-q', '-b', 'bugfix/t11-fix']);
    repo.commit('fix: early', { 'src/a.ts': lines(10, { 3: 'fixed' }) }, MERGE_AT - 1800);
    repo.git(['checkout', '-q', 'main']);
    repo.git(
      [
        'merge',
        '--no-ff',
        '-q',
        '-m',
        'Merge pull request #1 from owner/feature/t10-work',
        'feature/t10-work',
      ],
      MERGE_AT,
    );
    repo.git(
      [
        'merge',
        '--no-ff',
        '-q',
        '-m',
        'Merge pull request #2 from owner/bugfix/t11-fix',
        'bugfix/t11-fix',
      ],
      MERGE_AT + DAY,
    );

    const r = report();
    expect(r.wide.count).toBe(1);
    expect(r.line.count).toBe(0);
  });

  test('window: same second is outside', () => {
    addTask();
    fixAt(MERGE_AT, { 'src/a.ts': lines(10, { 3: 'fixed' }) });
    expect(report().line.count).toBe(0);
  });

  test('window: upper bound inclusive', () => {
    addTask();
    fixAt(MERGE_AT + 14 * DAY, { 'src/a.ts': lines(10, { 3: 'fixed' }) });
    expect(report().line.count).toBe(1);
    repo.cleanup();
    repo = new TempRepo();
    repo.commit('chore: base', { 'README.md': 'base\n' }, BASE);
    addTask();
    fixAt(MERGE_AT + 14 * DAY + 1, { 'src/a.ts': lines(10, { 3: 'fixed' }) });
    expect(report().line.count).toBe(0);
  });

  test('path with spaces and Japanese', () => {
    const path = 'src/日本 語/a b.ts';
    addTask(path);
    const fix = fixAt(MERGE_AT + DAY, { [path]: lines(10, { 3: 'fixed' }) });
    expect(report().lineTasks[0].evidence).toEqual([{ fixHash: fix, path, ranges: [[3, 3]] }]);
  });

  test('crlf output handled', () => {
    addTask('src/a.ts', lines(10, {}, '\r\n'));
    fixAt(MERGE_AT + DAY, { 'src/a.ts': lines(10, { 3: 'fixed' }, '\r\n') });
    expect(report().line.count).toBe(1);
  });

  test('test files and docs are not blamed', () => {
    addTask('src/a.test.ts');
    fixAt(MERGE_AT + DAY, { 'src/a.test.ts': lines(10, { 3: 'fixed' }) });
    const r = report();
    expect(r.line.count).toBe(0);
    expect(r.blameFailures).toBe(0);
  });

  test('one fix with two hunks is split by hunk (batched blame)', () => {
    repo.taskMerge(
      'feature/t10-work',
      1,
      [{ message: 'feat: ten', files: { 'src/a.ts': lines(10) }, at: MERGE_AT - 3600 }],
      MERGE_AT,
    );
    // Task 12 later rewrites line 8, so the two hunks of the fix belong to different tasks.
    repo.taskMerge(
      'feature/t12-work',
      2,
      [
        {
          message: 'feat: twelve',
          files: { 'src/a.ts': lines(10, { 8: 'twelve' }) },
          at: MERGE_AT + DAY,
        },
      ],
      MERGE_AT + DAY + 60,
    );
    const fix = fixAt(MERGE_AT + 2 * DAY, { 'src/a.ts': lines(10, { 2: 'x', 8: 'y' }) }, 13);

    const r = report();
    const byTask = new Map(r.lineTasks.map((t) => [t.taskId, t.evidence]));
    expect(byTask.get(10)).toEqual([{ fixHash: fix, path: 'src/a.ts', ranges: [[2, 2]] }]);
    expect(byTask.get(12)).toEqual([{ fixHash: fix, path: 'src/a.ts', ranges: [[8, 8]] }]);
  });

  test('root commit is skipped', () => {
    const root = loadCommits(repo.dir, 'main').at(-1)!;
    expect(blameFixHunks(repo.dir, root, () => true)).toEqual({ hunks: [], failures: 0 });
  });

  test('hunk header: omitted count', () => {
    const diff = ['@@ -3 +3 @@', '-a', '+b', '@@ -5,0 +6,2 @@', '+c', '@@ -8,3 +9 @@'].join('\n');
    expect(parseOldRanges(diff)).toEqual([
      [3, 3],
      [8, 10],
    ]);
  });

  test('scene 8: blame failure counted through classifyLines, once per fix', () => {
    addTask();
    fixAt(MERGE_AT + DAY, { 'src/a.ts': lines(10, { 3: 'fixed' }) }, 11);
    // A second task whose window also holds the fix must not blame it again.
    repo.taskMerge(
      'feature/t12-work',
      2,
      [{ message: 'feat: twelve', files: { 'src/c.ts': lines(3) }, at: MERGE_AT - 7200 }],
      MERGE_AT - 3600,
    );
    const commits = loadCommits(repo.dir, 'main');
    let calls = 0;
    const result = classifyLines({
      commits,
      entries: assignEntries(commits, commits[0].hash),
      asOfEpoch: epoch('2026-04-01T00:00:00Z'),
      days: 14,
      blameOf: () => {
        calls += 1;
        return { hunks: [], failures: 2 };
      },
    });
    expect(calls).toBe(1);
    expect(result.blameFailures).toBe(2);
    expect(result.line.count).toBe(0);
  });
});
