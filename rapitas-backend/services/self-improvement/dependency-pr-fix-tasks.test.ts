/**
 * dependency-pr-fix-tasks.test
 *
 * Pins the seven rows of the filing boundary table on the pure decision
 * function, and the gh response parser's rejection of unexpected shapes.
 */
import { describe, it, expect } from 'bun:test';
import {
  classifyUpdate,
  decideDependencyPrFilings,
  formatMarker,
  isNotStarted,
  parseDependencyPrList,
  parseMarker,
  type CheckEntry,
  type DependencyPr,
  type ExistingFixTask,
} from './dependency-pr-fix-tasks';

const BLOCKING = ['Lint Code', 'Check Frontend'];
const fail = (name = 'Lint Code'): CheckEntry => ({ name, state: 'failure' });
const ok = (name: string): CheckEntry => ({ name, state: 'success' });

const pr = (
  number: number,
  checks: CheckEntry[] = [fail(), ok('Check Frontend')],
  title = 'Bump lodash from 4.17.20 to 4.17.21',
): DependencyPr => ({ number, title, url: `https://github.com/o/r/pull/${number}`, checks });

const task = (over: Partial<ExistingFixTask> & { prNumber: number }): ExistingFixTask => ({
  taskId: 500 + over.prNumber,
  status: 'todo',
  notStarted: true,
  ...over,
});

const passing = (n: number) => pr(n, [ok('Lint Code'), ok('Check Frontend')]);

const decide = (prs: DependencyPr[], existing: ExistingFixTask[] = []) =>
  decideDependencyPrFilings({ prs, blockingChecks: BLOCKING, existing });

describe('境界1: 失敗確定で起票', () => {
  it('files one task per PR with the failed check names', () => {
    const d = decide([pr(1), pr(2, [ok('Lint Code'), fail('Check Frontend')])]);
    expect(d.toFile.map((f) => [f.pr.number, f.failedChecks])).toEqual([
      [1, ['Lint Code']],
      [2, ['Check Frontend']],
    ]);
  });
  it('同じ検査名の重複を畳む', () => {
    const d = decide([pr(1, [fail(), fail(), ok('Check Frontend')])]);
    expect(d.toFile[0].failedChecks).toEqual(['Lint Code']);
  });
  it('a non-blocking failure is not a failure to fix', () => {
    const d = decide([pr(1, [fail('Optional'), ok('Lint Code')])]);
    expect(d.toFile).toHaveLength(0);
    expect(d.skipped).toEqual([{ key: 'pr-1', reason: 'checks_passing' }]);
  });
});

describe('境界2: 一つでも実行中なら起票しない', () => {
  it('skips a PR with a failure and a running check', () => {
    const d = decide([pr(1, [fail(), { name: 'Check Frontend', state: 'pending' }])]);
    expect(d.toFile).toHaveLength(0);
    expect(d.skipped).toEqual([{ key: 'pr-1', reason: 'checks_running' }]);
  });
  it('skips a PR whose blocking checks have not reported at all', () => {
    expect(decide([pr(1, [])]).skipped).toEqual([{ key: 'pr-1', reason: 'checks_running' }]);
  });
  it('cancelled は確定扱いにしない', () => {
    const d = decide([pr(1, [fail(), { name: 'Check Frontend', state: 'unconfirmed' }])]);
    expect(d.toFile).toHaveLength(0);
    expect(d.skipped[0].reason).toBe('checks_unconfirmed');
  });
});

describe('境界3: 同じ PR は重複起票しない', () => {
  it('skips a PR that already has an unfinished task', () => {
    const d = decide([pr(1)], [task({ prNumber: 1 })]);
    expect(d.toFile).toHaveLength(0);
    expect(d.skipped).toEqual([{ key: 'pr-1', reason: 'already_filed' }]);
  });
  it('files again when the earlier task is finished', () => {
    expect(decide([pr(1)], [task({ prNumber: 1, status: 'done' })]).toFile).toHaveLength(1);
  });
});

describe('境界4: 閉じた PR の draft を取り消し対象にする', () => {
  it('returns an unstarted task of a PR that is no longer open', () => {
    const d = decide([], [task({ prNumber: 9 })]);
    expect(d.toCancel.map((t) => t.taskId)).toEqual([509]);
    expect(d.toFile).toHaveLength(0);
  });
  it('leaves a started task alone', () => {
    expect(decide([], [task({ prNumber: 9, notStarted: false })]).toCancel).toHaveLength(0);
  });
  it('does not return a finished task', () => {
    expect(decide([], [task({ prNumber: 9, status: 'cancelled' })]).toCancel).toHaveLength(0);
  });
  it('does not cancel the task of a PR that is still open', () => {
    expect(decide([pr(9)], [task({ prNumber: 9 })]).toCancel).toHaveLength(0);
  });
});

describe('境界5: メジャー更新は skipped に理由を残す', () => {
  it('files nothing and keeps major_update', () => {
    const d = decide([pr(1, undefined, 'Bump react from 18.3.1 to 19.0.0')]);
    expect(d.toFile).toHaveLength(0);
    expect(d.skipped).toEqual([{ key: 'pr-1', reason: 'major_update' }]);
  });
  it('an unreadable title is not filed either', () => {
    const d = decide([pr(1, undefined, 'Bump the npm group with 3 updates')]);
    expect(d.skipped).toEqual([{ key: 'pr-1', reason: 'update_type_unknown' }]);
  });
  it('classifies minor, patch and v-prefixed versions', () => {
    expect(classifyUpdate('Bump a from 1.2.3 to 1.3.0')).toBe('not_major');
    expect(classifyUpdate('Bump a from v1.2.3 to v2.0.0')).toBe('major');
    expect(classifyUpdate('Bump a from 4 to 5')).toBe('major');
  });
});

describe('境界6: 上限 2 件', () => {
  it('files nothing when two tasks are unfinished', () => {
    const d = decide(
      [passing(1), passing(2), pr(3)],
      [task({ prNumber: 1 }), task({ prNumber: 2 })],
    );
    expect(d.toFile).toHaveLength(0);
    expect(d.skipped).toContainEqual({ key: 'pr-3', reason: 'limit_reached' });
  });
  it('上限ちょうど 1 件: files at most one more', () => {
    const d = decide([passing(1), pr(3), pr(4)], [task({ prNumber: 1 })]);
    expect(d.toFile.map((f) => f.pr.number)).toEqual([3]);
    expect(d.skipped).toContainEqual({ key: 'pr-4', reason: 'limit_reached' });
  });
  it('files at most two when none are unfinished', () => {
    expect(decide([pr(1), pr(2), pr(3)]).toFile).toHaveLength(2);
  });
  it('a task about to be cancelled does not take a slot', () => {
    const d = decide([pr(3)], [task({ prNumber: 1 }), task({ prNumber: 2 })]);
    expect(d.toCancel).toHaveLength(2);
    expect(d.toFile.map((f) => f.pr.number)).toEqual([3]);
  });
});

describe('境界7: gh 失敗と想定外の形は failure', () => {
  const bad: [string, unknown][] = [
    ['empty object', {}],
    ['null', null],
    ['string', 'x'],
    ['element not object', [1]],
    ['no number', [{ title: 't', url: 'u', statusCheckRollup: [] }]],
    ['no rollup', [{ number: 1, title: 't', url: 'u' }]],
    ['rollup not array', [{ number: 1, title: 't', url: 'u', statusCheckRollup: {} }]],
    [
      'completed run without conclusion',
      [
        {
          number: 1,
          title: 't',
          url: 'u',
          statusCheckRollup: [{ name: 'A', status: 'COMPLETED' }],
        },
      ],
    ],
    [
      'unknown conclusion',
      [
        {
          number: 1,
          title: 't',
          url: 'u',
          statusCheckRollup: [{ name: 'A', status: 'COMPLETED', conclusion: 'WEIRD' }],
        },
      ],
    ],
    [
      'unknown status state',
      [{ number: 1, title: 't', url: 'u', statusCheckRollup: [{ context: 'A', state: 'WEIRD' }] }],
    ],
    ['rollup entry not a check', [{ number: 1, title: 't', url: 'u', statusCheckRollup: [{}] }]],
  ];
  for (const [label, raw] of bad) {
    it(`rejects ${label}`, () => {
      const r = parseDependencyPrList(raw);
      expect(r.ok).toBe(false);
    });
  }
  it('空の一覧は failure ではない', () => {
    expect(parseDependencyPrList([])).toEqual({ ok: true, prs: [] });
  });
  it('reads CheckRun and StatusContext entries', () => {
    const r = parseDependencyPrList([
      {
        number: 5,
        title: 't',
        url: 'u',
        statusCheckRollup: [
          { __typename: 'CheckRun', name: 'A', status: 'COMPLETED', conclusion: 'FAILURE' },
          { __typename: 'CheckRun', name: 'B', status: 'IN_PROGRESS', conclusion: '' },
          { __typename: 'CheckRun', name: 'C', status: 'COMPLETED', conclusion: 'CANCELLED' },
          { __typename: 'CheckRun', name: 'D', status: 'COMPLETED', conclusion: 'SUCCESS' },
          { __typename: 'StatusContext', context: 'E', state: 'ERROR' },
        ],
      },
    ]);
    expect(r.ok && r.prs[0].checks.map((c) => c.state)).toEqual([
      'failure',
      'pending',
      'unconfirmed',
      'success',
      'failure',
    ]);
  });
});

describe('marker and not-started helpers', () => {
  it('round-trips the PR number', () => {
    expect(parseMarker(`${formatMarker(2107)}\nbody`)).toBe(2107);
    expect(parseMarker('no marker')).toBeNull();
    expect(parseMarker(null)).toBeNull();
  });
  it('treats only todo with no workflow progress as not started', () => {
    expect(isNotStarted('todo', null)).toBe(true);
    expect(isNotStarted('todo', 'draft')).toBe(true);
    expect(isNotStarted('todo', 'research_done')).toBe(false);
    expect(isNotStarted('in_progress', null)).toBe(false);
  });
});

describe('境界2b: 必須検査が未報告', () => {
  const required = ['Lint Code', 'Check Frontend'];
  it('waits when a required check has not reported', () => {
    const d = decideDependencyPrFilings({
      prs: [pr(1, [fail()])],
      blockingChecks: [...required, 'Optional conditional'],
      requiredChecks: required,
      existing: [],
    });
    expect(d.toFile).toHaveLength(0);
    expect(d.skipped).toEqual([{ key: 'pr-1', reason: 'checks_running' }]);
  });
  it('files when only a conditional check is absent', () => {
    const d = decideDependencyPrFilings({
      prs: [pr(1)],
      blockingChecks: [...required, 'Optional conditional'],
      requiredChecks: required,
      existing: [],
    });
    expect(d.toFile).toHaveLength(1);
  });
  it('ACTION_REQUIRED は確定扱いにしない', () => {
    const r = parseDependencyPrList([
      {
        number: 1,
        title: 't',
        url: 'u',
        statusCheckRollup: [{ name: 'A', status: 'COMPLETED', conclusion: 'ACTION_REQUIRED' }],
      },
    ]);
    expect(r.ok && r.prs[0].checks[0].state).toBe('unconfirmed');
  });
  it('checks are matched by exact name, case sensitive', () => {
    const d = decideDependencyPrFilings({
      prs: [pr(1, [{ name: 'lint code', state: 'failure' }])],
      blockingChecks: ['Lint Code'],
      existing: [],
    });
    expect(d.skipped[0].reason).toBe('checks_running');
  });
});
