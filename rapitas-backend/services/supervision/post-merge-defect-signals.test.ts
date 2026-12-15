/**
 * post-merge-defect-signals tests
 *
 * Case tables pinning, per signal, when a merged task counts as a post-merge
 * defect, when it does not, and when it cannot be judged; plus de-duplication.
 */
import { describe, expect, test } from 'bun:test';
import {
  judgeCiFirstRedSignal,
  judgeConcernReferenceSignal,
  judgeFixReferenceSignal,
  judgeRevertSignal,
  mergeDefectSignals,
  type CiRun,
  type SignalResult,
} from './post-merge-defect-signals';

const MERGE = 'sha-merge';
const run = (over: Partial<CiRun>): CiRun => ({
  sha: 'x',
  conclusion: 'success',
  failedJobs: [],
  createdAt: '2026-12-01T00:00:00Z',
  mergesInRun: 1,
  ...over,
});
const prev = run({ sha: 'sha-prev', createdAt: '2026-12-01T00:00:00Z' });
const EXTERNAL = ['zizmor'];

describe('judgeRevertSignal', () => {
  const cases: Array<[string, Parameters<typeof judgeRevertSignal>[0], string]> = [
    ['revertSha present', { mergeSha: MERGE, revertSha: 'r1', failureKind: null }, 'counted'],
    ['rollback_72h', { mergeSha: MERGE, revertSha: null, failureKind: 'rollback_72h' }, 'counted'],
    [
      'empty revertSha string, no kind',
      { mergeSha: MERGE, revertSha: '', failureKind: null },
      'not_counted',
    ],
    [
      'other failureKind',
      { mergeSha: MERGE, revertSha: null, failureKind: 'critical_incident' },
      'not_counted',
    ],
    [
      'no merge sha, no revert info',
      { mergeSha: null, revertSha: null, failureKind: null },
      'undeterminable',
    ],
    [
      'no merge sha but revert present',
      { mergeSha: null, revertSha: 'r1', failureKind: null },
      'counted',
    ],
  ];
  test.each(cases)('%s -> %s', (_n, input, status) => {
    const r = judgeRevertSignal(input);
    expect(r.kind).toBe('revert');
    expect(r.status).toBe(status as SignalResult['status']);
  });
  test('counted result carries evidence', () => {
    expect(
      judgeRevertSignal({ mergeSha: MERGE, revertSha: 'r1', failureKind: null }).evidence,
    ).toContain('r1');
  });
});

describe('judgeCiFirstRedSignal', () => {
  const target = (over: Partial<CiRun> = {}) =>
    run({
      sha: MERGE,
      conclusion: 'failure',
      failedJobs: ['unit'],
      createdAt: '2026-12-02T00:00:00Z',
      ...over,
    });
  const cases: Array<[string, CiRun[] | null, string | null, string]> = [
    ['first red after green', [prev, target()], MERGE, 'counted'],
    ['unordered input still finds previous', [target(), prev], MERGE, 'counted'],
    ['empty failed jobs still counts', [prev, target({ failedJobs: [] })], MERGE, 'counted'],
    [
      'previous cancelled is skipped',
      [
        prev,
        run({ sha: 'c', conclusion: 'cancelled', createdAt: '2026-12-01T12:00:00Z' }),
        target(),
      ],
      MERGE,
      'counted',
    ],
    [
      'run succeeded',
      [prev, target({ conclusion: 'success', failedJobs: [] })],
      MERGE,
      'not_counted',
    ],
    [
      'already red before',
      [run({ sha: 'p', conclusion: 'failure', createdAt: '2026-12-01T00:00:00Z' }), target()],
      MERGE,
      'not_counted',
    ],
    ['only external job failed', [prev, target({ failedJobs: ['zizmor'] })], MERGE, 'not_counted'],
    [
      'external plus real job failed',
      [prev, target({ failedJobs: ['zizmor', 'unit'] })],
      MERGE,
      'counted',
    ],
    ['runs not fetched (null)', null, MERGE, 'undeterminable'],
    ['merge sha unknown', [prev, target()], null, 'undeterminable'],
    ['no run for the merge', [prev], MERGE, 'undeterminable'],
    ['cancelled run', [prev, target({ conclusion: 'cancelled' })], MERGE, 'undeterminable'],
    ['run shared by two merges', [prev, target({ mergesInRun: 2 })], MERGE, 'undeterminable'],
    ['no baseline run', [target()], MERGE, 'undeterminable'],
    ['empty history', [], MERGE, 'undeterminable'],
    ['unparseable createdAt', [prev, target({ createdAt: 'garbage' })], MERGE, 'undeterminable'],
    [
      'green re-run of same sha after red',
      [
        prev,
        target(),
        target({ conclusion: 'success', failedJobs: [], createdAt: '2026-12-02T01:00:00Z' }),
      ],
      MERGE,
      'not_counted',
    ],
    [
      'red re-run of same sha after red is still first red',
      [prev, target(), target({ createdAt: '2026-12-02T01:00:00Z' })],
      MERGE,
      'counted',
    ],
  ];
  test.each(cases)('%s -> %s', (_n, runs, mergeSha, status) => {
    const r = judgeCiFirstRedSignal({ mergeSha, runs, externalJobs: EXTERNAL });
    expect(r.kind).toBe('ci_first_red');
    expect(r.status).toBe(status as SignalResult['status']);
    if (status !== 'counted') expect(r.evidence).toEqual([]);
  });
  test('null runs never counted even with externalJobs empty', () => {
    expect(
      judgeCiFirstRedSignal({ mergeSha: MERGE, runs: null, externalJobs: [] }).status,
    ).not.toBe('counted');
  });
});

describe('judgeFixReferenceSignal', () => {
  const base = { taskId: 1816, prNumber: 1990, mergedAt: '2026-12-02T00:00:00Z' };
  const c = (message: string, committedAt = '2026-12-03T00:00:00Z') => ({
    sha: 'c1',
    message,
    committedAt,
  });
  const cases: Array<[string, ReturnType<typeof c>[] | null, string]> = [
    ['fix referencing task id', [c('fix(task-1816): handle null')], 'counted'],
    ['fix referencing t-prefixed id', [c('fix: crash from t1816')], 'counted'],
    ['fix referencing PR number', [c('fix(api): follow-up to #1990')], 'counted'],
    ['feat referencing task', [c('feat(task-1816): more')], 'not_counted'],
    ['chore referencing task', [c('chore: bump (task-1816)')], 'not_counted'],
    ['docs referencing PR', [c('docs: note on #1990')], 'not_counted'],
    ['fix without reference', [c('fix: random thing')], 'not_counted'],
    ['fix of another task', [c('fix(task-1817): other'), c('fix: see #19901')], 'not_counted'],
    ['id is prefix of longer id', [c('fix(task-18160): other')], 'not_counted'],
    [
      'fix committed before merge (the task own commits)',
      [c('fix(task-1816): own', '2026-12-01T00:00:00Z')],
      'not_counted',
    ],
    ['no commits', [], 'not_counted'],
    ['unparseable committedAt', [c('fix(task-1816): x', 'garbage')], 'undeterminable'],
    ['commit list not fetched', null, 'undeterminable'],
  ];
  test.each(cases)('%s -> %s', (_n, commits, status) => {
    const r = judgeFixReferenceSignal({ ...base, commits });
    expect(r.kind).toBe('fix_reference');
    expect(r.status).toBe(status as SignalResult['status']);
  });
  test('unparseable mergedAt is undeterminable', () => {
    const r = judgeFixReferenceSignal({
      ...base,
      mergedAt: 'garbage',
      commits: [c('fix(task-1816): x')],
    });
    expect(r.status).toBe('undeterminable');
  });
  test('evidence lists the commit sha', () => {
    expect(
      judgeFixReferenceSignal({ ...base, commits: [c('fix(task-1816): x')] }).evidence,
    ).toEqual(['c1']);
  });
});

describe('judgeConcernReferenceSignal', () => {
  test.each([[0], [1], [5]])('%i concerns never count', (n) => {
    const r = judgeConcernReferenceSignal({
      concernIds: Array.from({ length: n }, (_, i) => `k${i}`),
    });
    expect(r.kind).toBe('concern_reference');
    expect(r.status).toBe('not_counted');
    expect(r.reason).toContain('参考');
  });
});

describe('mergeDefectSignals', () => {
  const sig = (
    kind: SignalResult['kind'],
    status: SignalResult['status'],
    ev: string[] = [],
  ): SignalResult => ({
    kind,
    status,
    evidence: ev,
    reason: 'r',
  });
  test('empty input yields empty result', () => {
    expect(mergeDefectSignals([])).toEqual({ defects: [], undeterminable: [] });
  });
  test('one task found by revert + ci + fix is one defect, primary is revert, all evidence kept', () => {
    const out = mergeDefectSignals([
      { taskId: 1, signal: sig('fix_reference', 'counted', ['f1']) },
      { taskId: 1, signal: sig('ci_first_red', 'counted', ['run1']) },
      { taskId: 1, signal: sig('revert', 'counted', ['r1']) },
    ]);
    expect(out.defects).toHaveLength(1);
    expect(out.defects[0].primary).toBe('revert');
    expect(out.defects[0].signals.map((s) => s.kind).sort()).toEqual([
      'ci_first_red',
      'fix_reference',
      'revert',
    ]);
  });
  test.each([
    [['ci_first_red', 'fix_reference'], 'ci_first_red'],
    [['fix_reference', 'ci_first_red'], 'ci_first_red'],
    [['fix_reference'], 'fix_reference'],
  ] as const)('primary of %j is %s', (kinds, primary) => {
    const out = mergeDefectSignals(
      kinds.map((k) => ({ taskId: 2, signal: sig(k, 'counted', ['e']) })),
    );
    expect(out.defects).toHaveLength(1);
    expect(out.defects[0].primary).toBe(primary);
  });
  test('different tasks stay separate', () => {
    const out = mergeDefectSignals([
      { taskId: 1, signal: sig('revert', 'counted') },
      { taskId: 2, signal: sig('revert', 'counted') },
    ]);
    expect(out.defects.map((d) => d.taskId)).toEqual([1, 2]);
  });
  test('undeterminable never becomes a defect and is listed separately', () => {
    const out = mergeDefectSignals([
      { taskId: 3, signal: sig('ci_first_red', 'undeterminable') },
      { taskId: 3, signal: sig('revert', 'not_counted') },
    ]);
    expect(out.defects).toEqual([]);
    expect(out.undeterminable).toEqual([{ taskId: 3, kind: 'ci_first_red', reason: 'r' }]);
  });
  test('concern signal alone never makes a defect', () => {
    expect(
      mergeDefectSignals([{ taskId: 4, signal: sig('concern_reference', 'not_counted') }]).defects,
    ).toEqual([]);
  });
  test('task with a counted signal does not also list its undeterminable ones', () => {
    const out = mergeDefectSignals([
      { taskId: 5, signal: sig('revert', 'counted', ['r']) },
      { taskId: 5, signal: sig('ci_first_red', 'undeterminable') },
    ]);
    expect(out.defects).toHaveLength(1);
    expect(out.undeterminable).toEqual([]);
  });
});
