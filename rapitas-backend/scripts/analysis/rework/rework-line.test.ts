/**
 * rework-line tests (scenes 1-8)
 *
 * Each scene of the line-level rework spec is built in a throwaway git
 * repository with fixed commit dates and run through the production entry
 * `run(argv)`. Extra cases live in rework-line-edge.test.ts.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { run } from './rework-report';
import type { ReworkReport } from './rework-types';
import { DAY, TempRepo, epoch, lines } from './rework-test-helpers';

const BASE = epoch('2026-01-01T00:00:00Z');
const MERGE_AT = epoch('2026-01-10T12:00:00Z');
const AS_OF = '2026-03-01';

let repo: TempRepo;

beforeEach(() => {
  repo = new TempRepo();
  repo.commit('chore: base', { 'README.md': 'base\n' }, BASE);
});
afterEach(() => repo.cleanup());

/** Task 10 adds `src/a.ts` (10 lines) and is merged at MERGE_AT. */
function addTaskWithFile(body = lines(10)) {
  return repo.taskMerge(
    'feature/t10-work',
    1,
    [{ message: 'feat: task 10', files: { 'src/a.ts': body }, at: MERGE_AT - 3600 }],
    MERGE_AT,
  );
}

/** Merges a one-commit fix branch; the commit is dated `at - 60`. */
function addFix(id: number, message: string, files: Record<string, string | null>, at: number) {
  return repo.taskMerge(`bugfix/t${id}-fix`, id, [{ message, files, at: at - 60 }], at).commits[0];
}

function report(): ReworkReport {
  const result = run(['--as-of', AS_OF, '--ref', 'main', '--repo', repo.dir, '--json']);
  expect(result.stderr).toBe('');
  expect(result.code).toBe(0);
  return JSON.parse(result.stdout) as ReworkReport;
}

describe('rework-line scenes', () => {
  test('scene 1: another fix rewrote a line the task added within the window', () => {
    addTaskWithFile();
    const fix = addFix(
      11,
      'fix: correct line 3',
      { 'src/a.ts': lines(10, { 3: 'fixed' }) },
      MERGE_AT + 3 * DAY,
    );

    const r = report();
    expect(r.line.count).toBe(1);
    expect(r.lineTasks).toHaveLength(1);
    expect(r.lineTasks[0].taskId).toBe(10);
    expect(r.lineTasks[0].evidence).toEqual([{ fixHash: fix, path: 'src/a.ts', ranges: [[3, 3]] }]);
    expect(r.blameFailures).toBe(0);
  });

  test('scene 2: a fix on unrelated lines of the same file is wide-only', () => {
    repo.commit('chore: seed', { 'src/a.ts': lines(10) }, BASE + 100);
    repo.taskMerge(
      'feature/t10-work',
      1,
      [
        {
          message: 'feat: task 10',
          files: { 'src/a.ts': lines(10, { 9: 'task' }) },
          at: MERGE_AT - 3600,
        },
      ],
      MERGE_AT,
    );
    addFix(
      11,
      'fix: unrelated',
      { 'src/a.ts': lines(10, { 9: 'task', 1: 'other' }) },
      MERGE_AT + 3 * DAY,
    );

    const r = report();
    expect(r.wide.count).toBe(1);
    expect(r.line.count).toBe(0);
    expect(r.lineTasks).toEqual([]);
  });

  test('scene 3: pure addition', () => {
    addTaskWithFile();
    const body = lines(10).replace('l3\n', 'l3\nextra\n');
    addFix(11, 'fix: add a line', { 'src/a.ts': body }, MERGE_AT + 3 * DAY);

    const r = report();
    expect(r.wide.count).toBe(1);
    expect(r.line.count).toBe(0);
  });

  test.each(['feat: rewrite', 'refactor: rewrite', 'chore: rewrite'])(
    'scene 4: a non-fix type (%s) is not rework',
    (message) => {
      addTaskWithFile();
      addFix(11, message, { 'src/a.ts': lines(10, { 3: 'changed' }) }, MERGE_AT + 3 * DAY);
      expect(report().line.count).toBe(0);
    },
  );

  test('scene 5: a fix after the window is not rework', () => {
    addTaskWithFile();
    addFix(11, 'fix: too late', { 'src/a.ts': lines(10, { 3: 'late' }) }, MERGE_AT + 15 * DAY);
    expect(report().line.count).toBe(0);
  });

  test('scene 6: a fix on the task own branch is not rework', () => {
    repo.taskMerge(
      'feature/t10-work',
      1,
      [
        { message: 'feat: task 10', files: { 'src/a.ts': lines(10) }, at: MERGE_AT - 7200 },
        {
          message: 'fix: own follow-up',
          files: { 'src/a.ts': lines(10, { 3: 'own' }) },
          at: MERGE_AT - 3600,
        },
      ],
      MERGE_AT,
    );
    expect(report().line.count).toBe(0);
  });

  test('scene 7: rename', () => {
    addTaskWithFile();
    const fix = addFix(
      11,
      'fix: rename and correct',
      { 'src/a.ts': null, 'src/b.ts': lines(10, { 3: 'fixed' }) },
      MERGE_AT + 3 * DAY,
    );

    const r = report();
    expect(r.line.count).toBe(1);
    expect(r.lineTasks[0].evidence).toEqual([{ fixHash: fix, path: 'src/a.ts', ranges: [[3, 3]] }]);
  });

  test('scene 7: a fix on the new path after a separate rename is rework', () => {
    addTaskWithFile();
    addFix(12, 'refactor: rename', { 'src/a.ts': null, 'src/b.ts': lines(10) }, MERGE_AT + DAY);
    const fix = addFix(
      11,
      'fix: correct after rename',
      { 'src/b.ts': lines(10, { 3: 'fixed' }) },
      MERGE_AT + 3 * DAY,
    );

    const r = report();
    // Task 12 (the rename) is wide rework by the new path; task 10 is not.
    expect(r.tasks.map((t) => t.taskId)).toEqual([12]);
    expect(r.line.count).toBe(1);
    expect(r.lineTasks[0].taskId).toBe(10);
    expect(r.lineTasks[0].evidence).toEqual([{ fixHash: fix, path: 'src/b.ts', ranges: [[3, 3]] }]);
  });

  test('scene 8: blame failure counted', () => {
    const sha1 = '1'.repeat(40);
    const sha2 = '2'.repeat(40);
    // A gitlink has no blob, so `git blame` on it fails while the diff still shows a one-line hunk.
    repo.git(['checkout', '-q', '-b', 'feature/t10-work', 'main']);
    repo.git(['update-index', '--add', '--cacheinfo', `160000,${sha1},sub`]);
    repo.git(['commit', '-q', '-m', 'feat: add sub'], MERGE_AT - 3600);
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
    repo.git(['checkout', '-q', '-b', 'bugfix/t11-fix', 'main']);
    repo.git(['update-index', '--cacheinfo', `160000,${sha2},sub`]);
    repo.git(['commit', '-q', '-m', 'fix: bump sub'], MERGE_AT + 3 * DAY - 60);
    repo.git(['checkout', '-q', 'main']);
    repo.git(
      [
        'merge',
        '--no-ff',
        '-q',
        '-m',
        'Merge pull request #2 from owner/bugfix/t11-fix',
        'bugfix/t11-fix',
      ],
      MERGE_AT + 3 * DAY,
    );

    const r = report();
    expect(r.blameFailures).toBe(1);
    expect(r.line.count).toBe(0);
    expect(r.lineTasks).toEqual([]);
  });

  test('scene empty: no candidates', () => {
    const r = report();
    expect(r.denominator).toBe(0);
    expect(r.line).toEqual({ count: 0, rate: null });
    expect(r.blameFailures).toBe(0);
    expect(r.lineTasks).toEqual([]);
  });

  test('output is deterministic', () => {
    addTaskWithFile();
    addFix(
      11,
      'fix: correct line 3',
      { 'src/a.ts': lines(10, { 3: 'fixed' }) },
      MERGE_AT + 3 * DAY,
    );
    const argv = ['--as-of', AS_OF, '--ref', 'main', '--repo', repo.dir];
    expect(run(argv).stdout).toBe(run(argv).stdout);
    expect(run([...argv, '--json']).stdout).toBe(run([...argv, '--json']).stdout);
  });

  test('output: three counts side by side', () => {
    addTaskWithFile();
    addFix(
      11,
      'fix: correct line 3',
      { 'src/a.ts': lines(10, { 3: 'fixed' }) },
      MERGE_AT + 3 * DAY,
    );
    const argv = ['--as-of', AS_OF, '--ref', 'main', '--repo', repo.dir];
    const a = run(argv);
    expect(a.stdout).toContain('- strict rework: 0 (0.0%)');
    expect(a.stdout).toContain('- line rework: 1 (50.0%)');
    expect(a.stdout).toContain('- wide rework: 1 (50.0%)');
    expect(a.stdout).toContain('- blame failures: 0');
    expect(JSON.parse(run([...argv, '--json']).stdout).line).toEqual({ count: 1, rate: 0.5 });
  });
});
