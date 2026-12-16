/**
 * watcher-tick-held-conflict.test
 *
 * Task 1939 (PR #2114). Drives the REAL AutoMergeWatcher.tick → runCandidate → processCandidate
 * → handleGreenPr (loaded under a query string, because the shared harness replaces
 * auto-merge-steps with spies) → mergePullRequest → classifyMergeFailure. Only gh (child_process),
 * the DB, the notifier and the conflict handler's spy are fake.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import {
  fx,
  spies,
  installWatcherHarness,
  resetHarness,
} from '../../github-outage/__tests__/watcher-harness';

installWatcherHarness();

type Gh = { head: string; mergeState: string | null; readFails: boolean };
let gh: Gh;
let mergeAttempts = 0;
let snapshotReads = 0;
let snapshot: { state: string; fingerprint: string; mergeState?: string };

mock.module('child_process', () => ({
  execFile: (
    _file: string,
    args: string[],
    _opts: unknown,
    cb: (err: Error | null, out?: { stdout: string; stderr: string }) => void,
  ) => {
    const ok = (stdout: string) => cb(null, { stdout, stderr: '' });
    if (args[1] === 'merge') {
      mergeAttempts++;
      // The real shape of an execFile failure: the command line (with the pinned head) first.
      return cb(
        new Error(
          `Command failed: gh pr merge 2114 --merge --delete-branch --repo o/r --match-head-commit pinned\n` +
            'Pull Request is not mergeable: the merge commit cannot be cleanly created.',
        ),
      );
    }
    if (args.includes('commits')) return ok('1');
    if (args.includes('headRefOid,mergeStateStatus')) {
      if (gh.readFails) return cb(new Error('gh: network down'));
      return ok(JSON.stringify({ headRefOid: gh.head, mergeStateStatus: gh.mergeState }));
    }
    return ok(
      JSON.stringify({ number: 2114, state: 'OPEN', mergedAt: null, baseRefName: 'develop' }),
    );
  },
}));
mock.module('../../../agents/orchestrator/git-operations/pr/gh-cli-path', () => ({
  ghPath: () => 'gh',
}));
// NOTE: re-mocked AFTER the harness so the real merge-step also finds checkPreMergeDecision.
mock.module('../../auto-merge-task-guard', () => ({
  canContinueAutoMerge: async () => fx.guardOk,
  checkPreMergeDecision: async () => ({ ok: true as const, headSha: 'pinned' }),
}));
mock.module('../../verifier-completion-check', () => ({
  verifierConfirmedForCompletion: async () => true,
}));
mock.module('../../auto-merge-completion', () => ({ completeTaskRow: async () => true }));

const MIN = 60_000;
const realNow = Date.now;
let clock = 0;
type Watcher = { tick: () => Promise<void> };
let watcher: Watcher;
let realSnapshot: typeof import('../pr-snapshot');

beforeAll(async () => {
  // The real snapshot parser, so mergeState reaches runCandidate through the production code.
  realSnapshot = (await import('../pr-snapshot.ts?real')) as typeof import('../pr-snapshot');
  const real = (await import('../../auto-merge-steps/merge-step.ts?real')) as {
    handleGreenPr: (c: unknown, t: (c: unknown, r?: string) => Promise<boolean>) => Promise<never>;
  };
  spies.handleGreenPr.mockImplementation(async (...a: unknown[]) => {
    const [c, tryHandleConflict] = a as [unknown, (c: unknown, r?: string) => Promise<boolean>];
    return real.handleGreenPr(c, tryHandleConflict);
  });
  watcher = (await import('../../auto-merge-watcher')).AutoMergeWatcher.getInstance();
});

beforeEach(() => {
  resetHarness();
  clock = realNow();
  Date.now = () => clock;
  fx.tasks = [{ taskId: 1926, prNumber: 2114 }];
  fx.completedAt = new Date(clock); // inside the CI window: the memo decides, not the timeout
  fx.checks.set(2114, 'pass');
  gh = { head: 'pinned', mergeState: 'DIRTY', readFails: false };
  mergeAttempts = 0;
  snapshotReads = 0;
  snapshot = { state: 'open', fingerprint: 'fp', mergeState: 'DIRTY' };
  spies.handleMergeConflict.mockImplementation(async () => true);
  spies.readPrSnapshot.mockImplementation(async () => {
    snapshotReads++;
    return snapshot;
  });
});
afterEach(() => {
  Date.now = realNow;
});

const tick = async (advance = 1000) => {
  clock += advance;
  await watcher.tick();
};
const causes = () =>
  spies.recordTransition.mock.calls.map((c) => (c[0] as { cause: string }).cause);
const heldReasons = () =>
  spies.recordTransition.mock.calls
    .map((c) => c[0] as { cause: string; metadata: { reason: string } })
    .filter((t) => t.cause === 'auto_merge_held')
    .map((t) => t.metadata.reason);

describe('real tick: a failed merge', () => {
  test('tick: conflict failure carrying --match-head-commit is not held and reaches conflict handling', async () => {
    await tick();
    expect(mergeAttempts).toBe(1);
    expect(spies.handleMergeConflict).toHaveBeenCalledTimes(1);
    expect(heldReasons()).toEqual([]);
    expect(causes()).not.toContain('auto_merged');
    expect(causes()).not.toContain('auto_merge_blocked');
  });

  test('tick: a head that really moved is held, with no conflict handling and no merge success', async () => {
    gh.head = 'moved';
    await tick();
    expect(mergeAttempts).toBe(1);
    expect(spies.handleMergeConflict).not.toHaveBeenCalled();
    expect(heldReasons()).toEqual(['head changed after the pre-merge check']);
    expect(causes()).not.toContain('auto_merged');
  });

  test('tick: an unreadable re-read is held as indeterminate and never handed to the conflict path', async () => {
    gh.readFails = true;
    await tick();
    expect(spies.handleMergeConflict).not.toHaveBeenCalled();
    expect(heldReasons()).toHaveLength(1);
    expect(heldReasons()[0]).toContain('判定不能');
  });

  test('tick: conflict recheck failure holds instead of blocking', async () => {
    spies.handleMergeConflict.mockImplementation(async () => false);
    await tick();
    expect(spies.handleMergeConflict).toHaveBeenCalledTimes(1);
    expect(heldReasons()).toEqual(['conflict_unconfirmed']);
    expect(causes()).not.toContain('auto_merge_blocked');
    expect(spies.notify).not.toHaveBeenCalled();
  });
});

describe('real tick: other failures and repeats', () => {
  test('tick: same head + settled BLOCKED keeps the original failure path (not held as moved, not a conflict)', async () => {
    gh.mergeState = 'BLOCKED';
    spies.handleMergeConflict.mockImplementation(async () => false);
    await tick();
    // The original path: gh's "not mergeable" text means head-behind, so the branch is updated and retried.
    expect(heldReasons()).toEqual(['merge_retry']);
    expect(spies.handleMergeConflict).not.toHaveBeenCalled();
  });

  test.each(['UNKNOWN', null])(
    'tick: same head + mergeState %p is held as indeterminate',
    async (st) => {
      gh.mergeState = st;
      await tick();
      expect(spies.handleMergeConflict).not.toHaveBeenCalled();
      expect(heldReasons()).toHaveLength(1);
      expect(heldReasons()[0]).toContain('判定不能');
      expect(causes()).not.toContain('auto_merge_blocked');
    },
  );

  test('tick: an unconfirmed conflict is held every full evaluation, never blocked', async () => {
    spies.handleMergeConflict.mockImplementation(async () => false);
    await tick();
    await tick(31 * MIN); // past the memo window: a full evaluation, the merge is sent again
    expect(mergeAttempts).toBe(2);
    expect(spies.handleMergeConflict).toHaveBeenCalledTimes(2);
    expect(causes()).not.toContain('auto_merge_blocked');
    expect(new Set(heldReasons())).toEqual(new Set(['conflict_unconfirmed']));
  });
});

describe('real tick: a remembered hold', () => {
  test('tick: previously held DIRTY PR goes to conflict handling', async () => {
    gh.head = 'moved'; // first tick: held, memoized with the fingerprint
    const raw = (mergeStateStatus: unknown) => ({
      number: 2114,
      url: 'https://github.com/o/r/pull/2114',
      state: 'OPEN',
      headRefOid: 'x',
      baseRefName: 'develop',
      baseRefOid: 'y',
      isDraft: false,
      mergeStateStatus,
      statusCheckRollup: [],
    });
    // NOTE: fingerprint includes mergeStateStatus, so a DIRTY probe must see the DIRTY fingerprint
    // that the hold was memoized with: the first read already reports DIRTY (the hold came from a
    // failed merge, not from the state), only the production parser can turn it into mergeState.
    spies.readPrSnapshot.mockImplementation(async () => {
      snapshotReads++;
      return realSnapshot.snapshotFromJson(raw('DIRTY'), { prNumber: 2114, repository: 'o/r' });
    });
    await tick();
    expect(spies.handleMergeConflict).not.toHaveBeenCalled();
    await tick(4 * MIN);
    expect(spies.handleMergeConflict).toHaveBeenCalledTimes(1);
    expect(spies.handleMergeConflict.mock.calls[0][1]).toBe('held PR is DIRTY');
    expect(mergeAttempts).toBe(1); // the probe never re-sent a merge
    await tick(4 * MIN); // a hold record is written once, but the judgement repeats
    expect(spies.handleMergeConflict).toHaveBeenCalledTimes(2);
    expect(heldReasons()).toHaveLength(1);
  });

  test('tick: DIRTY hold within 3 minutes is skipped without a gh call', async () => {
    gh.head = 'moved';
    await tick();
    const reads = snapshotReads;
    await tick(60_000);
    expect(snapshotReads).toBe(reads);
    expect(spies.handleMergeConflict).not.toHaveBeenCalled();
  });

  test('tick: a held PR whose snapshot carries no mergeState is not sent to conflict handling', async () => {
    gh.head = 'moved';
    snapshot = { state: 'open', fingerprint: 'fp' };
    await tick();
    await tick(4 * MIN);
    expect(spies.handleMergeConflict).not.toHaveBeenCalled();
  });

  test('tick: a held PR whose snapshot is not DIRTY is not sent to conflict handling', async () => {
    gh.head = 'moved';
    snapshot = { state: 'open', fingerprint: 'fp', mergeState: 'BLOCKED' };
    await tick();
    await tick(4 * MIN);
    expect(spies.handleMergeConflict).not.toHaveBeenCalled();
  });
});
