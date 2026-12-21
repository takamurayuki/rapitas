/**
 * rework-report tests
 *
 * Each scene of the rework spec is built in a throwaway git repository with
 * fixed commit dates and run through the production entry `run(argv)`.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { run } from './rework-report';
import { DEFAULT_REWORK_DAYS, type ReworkReport } from './rework-types';
import { DAY, TempRepo, epoch } from './rework-test-helpers';

const BASE = epoch('2026-01-01T00:00:00Z');
const MERGE_AT = epoch('2026-01-10T12:00:00Z');
const AS_OF = '2026-03-01';

let repo: TempRepo;

beforeEach(() => {
  repo = new TempRepo();
  repo.commit('chore: base', { 'README.md': 'base\n' }, BASE);
});
afterEach(() => repo.cleanup());

/** Merges a one-commit task branch for task `id` and returns its hashes. */
function addTask(id: number, files: Record<string, string | null>, at: number, heading?: string) {
  return repo.taskMerge(
    `feature/t${id}-work`,
    id,
    [{ message: `feat: task ${id}`, files, at: at - 3600 }],
    at,
    heading,
  );
}

/** Merges a task branch whose single commit is a fix; returns that commit's hash. */
function addFix(id: number, message: string, files: Record<string, string | null>, at: number) {
  return repo.taskMerge(`bugfix/t${id}-fix`, id, [{ message, files, at: at - 60 }], at).commits[0];
}

function report(asOf = AS_OF, extra: string[] = []): ReworkReport {
  const result = run(['--as-of', asOf, '--ref', 'main', '--repo', repo.dir, '--json', ...extra]);
  expect(result.stderr).toBe('');
  expect(result.code).toBe(0);
  return JSON.parse(result.stdout) as ReworkReport;
}

describe('rework-report scenes', () => {
  test('scene 1: revert within window counts as strict and wide rework', () => {
    const task = repo.taskMerge(
      'feature/t10-thing',
      1,
      [{ message: 'feat: thing', files: { 'src/a.ts': 'a\n' }, at: MERGE_AT - 3600 }],
      MERGE_AT,
    );
    const revert = repo.revert(task.commits[0], MERGE_AT + 3 * DAY);

    const r = report();
    expect(r.denominator).toBe(1);
    expect(r.strict.count).toBe(1);
    expect(r.wide.count).toBe(1);
    expect(r.tasks[0].taskId).toBe(10);
    expect(r.tasks[0].revertHashes).toEqual([revert]);
  });

  test('scene 1: reverting the merge commit itself is rework', () => {
    const task = repo.taskMerge(
      'feature/t10-thing',
      1,
      [{ message: 'feat: thing', files: { 'src/a.ts': 'a\n' }, at: MERGE_AT - 3600 }],
      MERGE_AT,
    );
    repo.revert(task.merge, MERGE_AT + DAY, 1);

    const r = report();
    expect(r.strict.count).toBe(1);
    expect(r.wide.count).toBe(1);
  });

  test('scene 2: fix touching task product file counts only as wide', () => {
    addTask(10, { 'src/a.ts': 'a\n' }, MERGE_AT);
    const fix = addFix(11, 'fix(api): tweak a', { 'src/a.ts': 'a2\n' }, MERGE_AT + 3 * DAY);

    const r = report();
    expect(r.denominator).toBe(2);
    expect(r.strict.count).toBe(0);
    expect(r.wide.count).toBe(1);
    expect(r.tasks[0].taskId).toBe(10);
    expect(r.tasks[0].fixHashes).toEqual([fix]);
  });

  const EXCLUDED: Array<[string, string]> = [
    ['test file', 'src/a.test.ts'],
    ['lockfile', 'pnpm-lock.yaml'],
    ['generated messages', 'messages/ja.json'],
    ['docs', 'docs/guide.md'],
  ];
  test.each(EXCLUDED)(
    'scene 3: fix touching only excluded files is not rework (%s)',
    (_n, file) => {
      addTask(10, { 'src/a.ts': 'a\n', [file]: 'v1\n' }, MERGE_AT);
      addFix(11, 'fix: adjust generated', { [file]: 'v2\n' }, MERGE_AT + DAY);

      const r = report();
      expect(r.denominator).toBe(2);
      expect(r.wide.count).toBe(0);
    },
  );

  test("scene 4: fix inside the task's own branch is not rework", () => {
    repo.taskMerge(
      'feature/t10-thing',
      1,
      [
        { message: 'feat: thing', files: { 'src/a.ts': 'a\n' }, at: MERGE_AT - 7200 },
        { message: 'fix: own branch fix', files: { 'src/a.ts': 'a2\n' }, at: MERGE_AT - 3600 },
      ],
      MERGE_AT,
    );

    const r = report();
    expect(r.denominator).toBe(1);
    expect(r.wide.count).toBe(0);
  });

  test('scene 5: revert or fix after the window is not rework', () => {
    const task = addTask(10, { 'src/a.ts': 'a\n' }, MERGE_AT);
    repo.revert(task.commits[0], MERGE_AT + (DEFAULT_REWORK_DAYS + 1) * DAY);
    addTask(12, { 'src/b.ts': 'b\n' }, MERGE_AT + 20 * DAY);
    addFix(
      13,
      'fix: late',
      { 'src/b.ts': 'b2\n' },
      MERGE_AT + (20 + DEFAULT_REWORK_DAYS + 2) * DAY,
    );

    const r = report('2026-06-01');
    expect(r.denominator).toBe(3);
    expect(r.strict.count).toBe(0);
    expect(r.wide.count).toBe(0);
  });

  test('window boundary includes exactly days seconds and excludes one second later', () => {
    const a = addTask(10, { 'src/a.ts': 'a\n' }, MERGE_AT);
    repo.revert(a.commits[0], MERGE_AT + DEFAULT_REWORK_DAYS * DAY);
    const b = addTask(12, { 'src/b.ts': 'b\n' }, MERGE_AT + 20 * DAY);
    repo.revert(b.commits[0], MERGE_AT + (20 + DEFAULT_REWORK_DAYS) * DAY + 1);

    const r = report('2026-06-01');
    expect(r.strict.count).toBe(1);
    expect(r.tasks.map((t) => t.taskId)).toEqual([10]);
  });

  test('scene 6: merges younger than days are observing and not in denominator', () => {
    const task = addTask(10, { 'src/a.ts': 'a\n' }, epoch('2026-02-24T00:00:00Z'));
    repo.revert(task.commits[0], epoch('2026-02-25T00:00:00Z'));

    const r = report('2026-03-01');
    expect(r.observing).toBe(1);
    expect(r.denominator).toBe(0);
    expect(r.strict).toEqual({ count: 0, rate: null });
    expect(r.wide.count).toBe(0);
  });

  test('scene 7: unparsable task id is excluded and counted', () => {
    repo.taskMerge(
      'feature/no-id-here',
      5,
      [{ message: 'feat: x', files: { 'src/x.ts': 'x\n' }, at: MERGE_AT - 3600 }],
      MERGE_AT,
    );

    const r = report();
    expect(r.excluded).toBe(1);
    expect(r.denominator).toBe(0);
    expect(r.observing).toBe(0);
  });

  test('scene 8: non pull-request merges are ignored entirely', () => {
    repo.taskMerge(
      'feature/t10-thing',
      1,
      [{ message: 'feat: x', files: { 'src/x.ts': 'x\n' }, at: MERGE_AT - 3600 }],
      MERGE_AT,
      "Merge remote-tracking branch 'origin/feature/t10-thing'",
    );

    const r = report();
    expect(r.denominator).toBe(0);
    expect(r.excluded).toBe(0);
    expect(r.observing).toBe(0);
  });
});

describe('rework-report edge cases', () => {
  test('zero denominator yields null rates and exit 0', () => {
    const r = report();
    expect(r.denominator).toBe(0);
    expect(r.strict.rate).toBeNull();
    expect(r.wide.rate).toBeNull();
    const text = run(['--as-of', AS_OF, '--ref', 'main', '--repo', repo.dir]);
    expect(text.code).toBe(0);
    expect(text.stdout).toContain('n/a');
  });

  test('no rework yields zero counts', () => {
    addTask(10, { 'src/a.ts': 'a\n' }, MERGE_AT);
    const r = report();
    expect(r.denominator).toBe(1);
    expect(r.strict).toEqual({ count: 0, rate: 0 });
    expect(r.wide).toEqual({ count: 0, rate: 0 });
  });

  test('multiple fixes count the task once and list all evidence', () => {
    addTask(10, { 'src/a.ts': 'a\n', 'src/b.ts': 'b\n' }, MERGE_AT);
    const f1 = addFix(11, 'fix: a', { 'src/a.ts': 'a2\n' }, MERGE_AT + DAY);
    const f2 = addFix(12, 'fix: b', { 'src/b.ts': 'b2\n' }, MERGE_AT + 2 * DAY);

    const r = report();
    expect(r.wide.count).toBe(1);
    expect(r.tasks[0].fixHashes).toEqual([f1, f2]);
  });

  test('revert without reverts-commit line is not detected', () => {
    addTask(10, { 'src/a.ts': 'a\n' }, MERGE_AT);
    repo.commit('Revert "feat: thing"', { 'src/a.ts': null }, MERGE_AT + DAY);

    const r = report();
    expect(r.strict.count).toBe(0);
    expect(r.wide.count).toBe(0);
  });

  test('rename old path counts as task product file', () => {
    const body = Array.from({ length: 20 }, (_, i) => `line ${i}\n`).join('');
    addTask(10, { 'src/old.ts': body }, MERGE_AT);
    repo.git(['checkout', '-q', '-b', 'feature/t11-rename', 'main']);
    repo.git(['mv', 'src/old.ts', 'src/new.ts']);
    repo.git(['commit', '-q', '-m', 'fix: rename old'], MERGE_AT + DAY - 60);
    repo.git(['checkout', '-q', 'main']);
    repo.git(
      [
        'merge',
        '--no-ff',
        '-q',
        '-m',
        'Merge pull request #11 from owner/feature/t11-rename',
        'feature/t11-rename',
      ],
      MERGE_AT + DAY,
    );

    const r = report();
    expect(r.tasks.map((t) => t.taskId)).toEqual([10]);
  });

  test('subjects with CRLF and Japanese text are classified the same', () => {
    addTask(
      10,
      { 'src/a.ts': 'a\n' },
      MERGE_AT,
      'Merge pull request #1 from owner/feature/t10-日本語\r',
    );
    addFix(11, 'fix: 日本語の修正', { 'src/a.ts': 'a2\n' }, MERGE_AT + DAY);

    const r = report();
    expect(r.denominator).toBe(2);
    expect(r.tasks.map((t) => t.taskId)).toEqual([10]);
  });

  test('--days overrides the default window and defaults to DEFAULT_REWORK_DAYS', () => {
    const task = addTask(10, { 'src/a.ts': 'a\n' }, MERGE_AT);
    repo.revert(task.commits[0], MERGE_AT + 10 * DAY);

    expect(report().days).toBe(DEFAULT_REWORK_DAYS);
    expect(report().strict.count).toBe(1);
    const short = report(AS_OF, ['--days', '7']);
    expect(short.days).toBe(7);
    expect(short.strict.count).toBe(0);
  });

  test('invalid arguments exit 2 and missing ref exits 1 without output', () => {
    const base = ['--ref', 'main', '--repo', repo.dir];
    for (const argv of [
      ['--as-of', '2026-02-31', ...base],
      ['--as-of', 'yesterday', ...base],
      [...base],
      ['--as-of', AS_OF, '--days', '0', ...base],
      ['--as-of', AS_OF, '--days', 'abc', ...base],
      ['--as-of', AS_OF, '--days', '1.5', ...base],
    ]) {
      const r = run(argv);
      expect(r.code).toBe(2);
      expect(r.stdout).toBe('');
    }
    const missing = run(['--as-of', AS_OF, '--ref', 'no-such-ref', '--repo', repo.dir]);
    expect(missing.code).toBe(1);
    expect(missing.stdout).toBe('');
    expect(missing.stderr).not.toBe('');
  });

  test('commit bodies containing U+001E do not break loading', () => {
    const task = addTask(10, { 'src/a.ts': 'a\n' }, MERGE_AT);
    repo.git(
      [
        'commit',
        '-q',
        '--allow-empty',
        '-m',
        'chore: odd',
        '-m',
        'body with \u001e and \u001f inside',
      ],
      MERGE_AT + DAY / 2,
    );
    repo.revert(task.commits[0], MERGE_AT + DAY);

    const r = report();
    expect(r.strict.count).toBe(1);
    expect(r.denominator).toBe(1);
  });

  test('options given without a value exit 2 instead of using defaults', () => {
    const d = repo.dir;
    for (const argv of [
      ['--as-of', AS_OF, '--ref', 'main', '--repo'],
      ['--as-of', AS_OF, '--repo', d, '--ref'],
      ['--repo', d, '--ref', 'main', '--as-of'],
      ['--as-of', AS_OF, '--repo', '--ref', 'main'],
      ['--as-of', AS_OF, '--ref', 'main', '--repo', d, '--days'],
      ['--as-of', AS_OF, '--ref', 'main', '--repo', d, '--days', '--json'],
    ]) {
      const r = run(argv);
      expect(r.code).toBe(2);
      expect(r.stdout).toBe('');
    }
  });

  test('same input twice gives identical json', () => {
    const task = addTask(10, { 'src/a.ts': 'a\n' }, MERGE_AT);
    repo.revert(task.commits[0], MERGE_AT + DAY);
    const args = ['--as-of', AS_OF, '--ref', 'main', '--repo', repo.dir, '--json'];
    expect(run(args).stdout).toBe(run(args).stdout);
  });
});
