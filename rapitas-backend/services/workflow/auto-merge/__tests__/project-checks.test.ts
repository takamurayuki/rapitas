/**
 * project-checks.test
 *
 * A red CI of a repository that shares no check name with this app's quality gates must reach
 * the repair path, and must never be able to make a PR mergeable. Drives the REAL
 * processCandidate with the REAL check evaluation; only gh reads and the next steps are fakes.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import * as realChecks from '../../auto-merge-checks';
import type { PrCheck } from '../../auto-merge-checks';

const link = 'https://github.com/o/r/actions/runs/1/job/2';
const check = (name: string, bucket: string): PrCheck => ({ name, bucket, link });
let checks: PrCheck[] = [];
let mergeState: string | null = 'BLOCKED';
let required: string[] | null = [];

const readRequired = mock(async () => required);
const updateBranchIfBehind = mock(async (..._a: unknown[]) => true);
const handleCiFailure = mock(async (..._a: unknown[]) => {});
const handleGreenPr = mock(async (..._a: unknown[]) => 'completed');
const handlePendingTimeout = mock(async (..._a: unknown[]) => 'waiting');

mock.module('../../../../config/database', () => ({ prisma: {} }));
mock.module('../../auto-merge-checks', () => ({
  ...realChecks,
  readPrChecks: async () => checks,
  readMergeState: async () => mergeState,
  readIsDraft: async () => false,
}));
mock.module('../project-required-checks', () => ({ readRequiredCheckNames: readRequired }));
mock.module('../../auto-merge-ci-failure', () => ({ handleCiFailure }));
mock.module('../base-update', () => ({ updateBranchIfBehind }));
let mayContinue = true;
mock.module('../../auto-merge-task-guard', () => ({
  canContinueAutoMerge: async () => mayContinue,
}));
mock.module('../../auto-merge-premerge-gate', () => ({
  evaluatePreMergeGate: async () => ({ ok: true }),
  RATCHET_CHECK_NAME: 'ratchet',
}));
mock.module('../../auto-merge-pending-timeout', () => ({ handlePendingTimeout }));
mock.module('../../auto-merge-steps', () => ({
  handleGreenPr,
  handleMergeConflict: async () => false,
  mark: async () => {},
}));
mock.module('../../code-scanning', () => ({
  collectCodeqlRepair: async () => ({ kind: 'none' }),
  CODEQL_CHECK_NAME: 'CodeQL',
}));

const { processCandidate } = await import('../process-candidate');
const { isGreenButBehind, judgeProjectChecks, resolveGatingNames } =
  await import('../project-checks');

const candidate = { taskId: 2105, prNumber: 78, cwd: '/repo', mode: 'merge' } as never;
const OURS = new Set(['Lint Code', 'Test Backend']);

beforeEach(() => {
  checks = [check('mobile', 'pass'), check('verify', 'fail')];
  mergeState = 'BLOCKED';
  required = ['verify'];
  mayContinue = true;
  for (const m of [
    readRequired,
    updateBranchIfBehind,
    handleCiFailure,
    handleGreenPr,
    handlePendingTimeout,
  ])
    m.mockClear();
});

describe('a red CI in another repository', () => {
  test('its failed required check goes to the repair path', async () => {
    expect(await processCandidate(candidate, OURS)).toBe('hold');
    expect(handleCiFailure.mock.calls[0]?.[1]).toEqual(['verify']);
    expect(handlePendingTimeout).not.toHaveBeenCalled();
  });

  test('without branch protection every check it runs counts', async () => {
    required = [];
    mergeState = 'UNSTABLE';
    await processCandidate(candidate, OURS);
    expect(handleCiFailure.mock.calls[0]?.[1]).toEqual(['verify']);
  });

  test('a red check it does not require is no failure: the PR keeps waiting', async () => {
    required = ['mobile'];
    expect(await processCandidate(candidate, OURS)).toBe('hold');
    expect(handleCiFailure).not.toHaveBeenCalled();
    expect(handlePendingTimeout).toHaveBeenCalledTimes(1);
  });

  test('unreadable required checks are asked again soon, not remembered as a wait', async () => {
    required = null;
    expect(await processCandidate(candidate, OURS)).toBe('error');
    expect(handleCiFailure).not.toHaveBeenCalled();
  });
});

describe('a green PR of another repository whose base moved on', () => {
  beforeEach(() => {
    checks = [check('mobile', 'pass'), check('verify', 'pass')];
    mergeState = 'BEHIND';
  });

  test('its branch is updated, and it is neither merged nor timed out', async () => {
    expect(await processCandidate(candidate, OURS)).toBe('hold');
    expect(updateBranchIfBehind).toHaveBeenCalledTimes(1);
    expect(handleGreenPr).not.toHaveBeenCalled();
    expect(handleCiFailure).not.toHaveBeenCalled();
    expect(handlePendingTimeout).not.toHaveBeenCalled();
  });

  test('an update already spent on this head keeps waiting toward the timeout', async () => {
    updateBranchIfBehind.mockImplementationOnce(async () => false);
    expect(await processCandidate(candidate, OURS)).toBe('hold');
    expect(handlePendingTimeout).toHaveBeenCalledTimes(1);
  });

  test('a stopped task and pr mode leave the branch alone', async () => {
    mayContinue = false;
    await processCandidate(candidate, OURS);
    mayContinue = true;
    await processCandidate({ ...(candidate as object), mode: 'pr' } as never, OURS);
    expect(updateBranchIfBehind).not.toHaveBeenCalled();
  });

  test('unreadable required checks are asked again soon', async () => {
    required = null;
    expect(await processCandidate(candidate, OURS)).toBe('error');
    expect(updateBranchIfBehind).not.toHaveBeenCalled();
  });

  test.each([
    ['a required check is running', [check('verify', 'pending')], ['verify'], 'BEHIND', false],
    ['a required check failed', [check('verify', 'fail')], ['verify'], 'BEHIND', false],
    [
      'an optional check is running',
      [check('verify', 'pass'), check('x', 'pending')],
      ['verify'],
      'BEHIND',
      true,
    ],
    ['nothing is required', [check('verify', 'pass')], [], 'BEHIND', false],
    ['no check was reported', [], ['verify'], 'BEHIND', false],
    ['the branch is current', [check('verify', 'pass')], ['verify'], 'BLOCKED', false],
  ] as const)('%s', async (_label, list, names, state, expected) => {
    const pr = { cwd: '/r', prNumber: 1 };
    expect(await isGreenButBehind(pr, [...list], state, async () => [...names])).toBe(expected);
  });
});

describe('the names that gate one PR (CI badge, summary, hold record, recovery)', () => {
  const pr = { cwd: '/r', prNumber: 1 };
  test.each([
    [
      'this app’s own PR keeps this app’s gates',
      [check('Lint Code', 'pass'), check('x', 'pass')],
      ['verify'],
      ['Lint Code', 'Test Backend'],
    ],
    [
      'another repository is judged by its own required checks',
      [check('verify', 'pass'), check('mobile', 'fail')],
      ['verify'],
      ['verify'],
    ],
    [
      'another repository without required checks counts every check it runs',
      [check('verify', 'pass'), check('mobile', 'pass')],
      [],
      ['mobile', 'verify'],
    ],
    ['no check reported yet keeps this app’s gates', [], ['verify'], ['Lint Code', 'Test Backend']],
  ] as const)('%s', async (_label, list, names, expected) => {
    const got = await resolveGatingNames(pr, [...list], OURS, async () => [...names]);
    expect([...(got ?? [])].sort()).toEqual([...expected].sort());
  });

  test('unreadable required checks or an unreadable gate list answer null', async () => {
    const foreign = [check('verify', 'pass')];
    expect(await resolveGatingNames(pr, foreign, OURS, async () => null)).toBeNull();
    expect(await resolveGatingNames(pr, foreign, null, async () => ['verify'])).toBeNull();
  });
});

describe('what it must not change', () => {
  test('green or running checks of another repository cost no read and never merge by it', async () => {
    for (const bucket of ['pass', 'pending']) {
      checks = [check('verify', bucket)];
      expect(await processCandidate(candidate, OURS)).toBe('hold');
    }
    expect(readRequired).not.toHaveBeenCalled();
    expect(handleGreenPr).not.toHaveBeenCalled();
  });

  test('a clean PR still merges on GitHub’s own word', async () => {
    checks = [check('verify', 'pass')];
    mergeState = 'CLEAN';
    expect(await processCandidate(candidate, OURS)).toBe('merged');
  });

  test('this repository’s own gates are judged as before', async () => {
    checks = [check('Lint Code', 'fail'), check('verify', 'fail')];
    await processCandidate(candidate, OURS);
    expect(handleCiFailure.mock.calls[0]?.[1]).toEqual(['Lint Code']);
    expect(readRequired).not.toHaveBeenCalled();
  });

  test('a merge state that says nothing about checks is not a failure', async () => {
    for (const state of ['UNKNOWN', 'CLEAN', null])
      expect(await judgeProjectChecks({ cwd: '/r', prNumber: 1 }, checks, state)).toEqual({
        kind: 'none',
      });
  });
});
