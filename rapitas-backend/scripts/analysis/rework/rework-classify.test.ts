/**
 * rework-classify tests
 *
 * Pure-rule boundaries on hand-written commit lists, without running git.
 */
import { describe, expect, test } from 'bun:test';
import { assignEntries, classify, isProductFile, parseMergeSubject } from './rework-classify';
import { DEFAULT_REWORK_DAYS, type GitCommit } from './rework-types';

const DAY = 86400;

function commit(
  hash: string,
  parents: string[],
  time: number,
  subject: string,
  body = '',
): GitCommit {
  return { hash, parents, time, subject, body };
}

const h = (c: string) => c.repeat(40);

describe('parseMergeSubject', () => {
  test('reads PR number and task id from the fixed heading shape', () => {
    expect(parseMergeSubject('Merge pull request #12 from o/feature/t345-slug')).toEqual({
      kind: 'task',
      pr: 12,
      taskId: 345,
    });
    expect(parseMergeSubject('Merge pull request #1 from o/chore/t7-x\r').kind).toBe('task');
  });

  test('PR merge without a readable id is excluded; other merges are ignored', () => {
    expect(parseMergeSubject('Merge pull request #1 from o/feature/foo').kind).toBe('excluded');
    expect(parseMergeSubject('Merge pull request #1 from o/hotfix/t3-x').kind).toBe('excluded');
    expect(parseMergeSubject("Merge remote-tracking branch 'origin/x'").kind).toBe('ignored');
    expect(parseMergeSubject('Merge branch main').kind).toBe('ignored');
  });
});

describe('isProductFile', () => {
  test.each([
    ['src/a.ts', true],
    ['rapitas-backend/routes/x.ts', true],
    ['src/a.test.ts', false],
    ['x/__tests__/a.ts', false],
    ['src/a.spec.tsx', false],
    ['pnpm-lock.yaml', false],
    ['rapitas-backend/bun.lock', false],
    ['package-lock.json', false],
    ['messages/ja.json', false],
    ['rapitas-frontend/messages/en.json', false],
    ['docs/adr/1.md', false],
  ])('%s -> %p', (path, expected) => {
    expect(isProductFile(path)).toBe(expected);
  });
});

describe('assignEntries + classify', () => {
  // base <- m1 (merges branch b1) ; revert r1 as a direct commit afterwards
  function history(revertTime: number) {
    const base = commit(h('a'), [], 0, 'chore: base');
    const b1 = commit(h('b'), [base.hash], 10, 'feat: x');
    const m1 = commit(
      h('c'),
      [base.hash, b1.hash],
      100,
      'Merge pull request #1 from o/feature/t1-x',
    );
    const r1 = commit(
      h('d'),
      [m1.hash],
      revertTime,
      'Revert "feat: x"',
      `This reverts commit ${b1.hash}.\n`,
    );
    return [r1, m1, b1, base];
  }
  const run = (revertTime: number, asOf = 100 + 40 * DAY, days = DEFAULT_REWORK_DAYS) => {
    const commits = history(revertTime);
    return classify({
      entries: assignEntries(commits, commits[0].hash),
      asOfEpoch: asOf,
      days,
      filesOf: () => ['src/a.ts'],
    });
  };

  test('branch commits belong to the merge entry, not to the base', () => {
    const commits = history(200);
    const entries = assignEntries(commits, commits[0].hash);
    expect(entries.map((e) => e.members.map((m) => m.hash))).toEqual([
      [h('a')],
      [h('b')],
      [h('d')],
    ]);
  });

  test('revert exactly days seconds after merge is inside, one second later is outside', () => {
    expect(run(100 + DEFAULT_REWORK_DAYS * DAY).strict.count).toBe(1);
    expect(run(100 + DEFAULT_REWORK_DAYS * DAY + 1).strict.count).toBe(0);
  });

  test('merge exactly days old at as-of is judged, one second younger is observing', () => {
    const judged = run(200, 100 + DEFAULT_REWORK_DAYS * DAY);
    expect(judged.denominator).toBe(1);
    const observing = run(200, 100 + DEFAULT_REWORK_DAYS * DAY - 1);
    expect(observing.observing).toBe(1);
    expect(observing.denominator).toBe(0);
  });

  test('a revert that shares the merge second but sits earlier in the chain does not count', () => {
    const base = commit(h('a'), [], 0, 'chore: base');
    const b1 = commit(h('b'), [base.hash], 10, 'feat: x');
    const rEarly = commit(
      h('e'),
      [base.hash],
      100,
      'Revert "x"',
      `This reverts commit ${b1.hash}\n`,
    );
    const m1 = commit(
      h('c'),
      [rEarly.hash, b1.hash],
      100,
      'Merge pull request #1 from o/feature/t1-x',
    );
    const commits = [m1, rEarly, b1, base];
    const result = classify({
      entries: assignEntries(commits, m1.hash),
      asOfEpoch: 100 + 40 * DAY,
      days: DEFAULT_REWORK_DAYS,
      filesOf: () => [],
    });
    expect(result.strict.count).toBe(0);
  });

  test('empty history yields zero counts and null rates', () => {
    const result = classify({
      entries: [],
      asOfEpoch: 1,
      days: DEFAULT_REWORK_DAYS,
      filesOf: () => [],
    });
    expect(result.denominator).toBe(0);
    expect(result.wide.rate).toBeNull();
  });
});
