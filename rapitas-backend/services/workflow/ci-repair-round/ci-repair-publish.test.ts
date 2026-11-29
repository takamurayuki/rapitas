/**
 * ci-repair-publish tests — the implementer-end publication of a CI-repair
 * fix (plan §公開処理の流れ（pushCiRepairFixIfDue）): only in a CI-repair
 * round, screened before commit, pushed to the PR branch, and every failure
 * surfaced as a non-proceeding outcome.
 */
import { describe, expect, test } from 'bun:test';
import { pushCiRepairFixIfDue, blockCiRepairRound } from './ci-repair-publish';
import {
  BRANCH,
  F,
  MERGED,
  N,
  fakeDeps,
  firstRoundRows,
  makeRepo,
} from './ci-repair-publish.fixture';

describe('pushCiRepairFixIfDue', () => {
  test('a normal round (no ci_repair) does nothing', async () => {
    const repo = makeRepo();
    const r = await pushCiRepairFixIfDue(1, fakeDeps(repo, []));
    expect(r).toMatchObject({ outcome: 'not_ci_repair_round', proceed: true });
    expect(repo.gitCalls).toEqual([]);
    expect(repo.records).toEqual([]);
  });

  test('a round already closed by a newer merge hold does nothing', async () => {
    const repo = makeRepo();
    const rows = [
      ...firstRoundRows(),
      { cause: 'verify_awaiting_required_merge', createdAt: new Date(3_000), metadata: '{}' },
    ];
    expect((await pushCiRepairFixIfDue(1, fakeDeps(repo, rows))).outcome).toBe(
      'not_ci_repair_round',
    );
  });

  test('commits and pushes the fix, then records ci_repair_fix_pushed', async () => {
    const repo = makeRepo();
    const r = await pushCiRepairFixIfDue(1, fakeDeps(repo));
    expect(r).toMatchObject({ outcome: 'pushed', proceed: true, pushedSha: N, failedHeadSha: F });
    expect(repo.pushes).toEqual([`${BRANCH}@${N}`]);
    expect(repo.remote).toBe(N);
    expect(repo.records.map((x) => x.cause)).toEqual(['ci_repair_fix_pushed']);
    expect(repo.records[0].metadata).toMatchObject({ pushedSha: N, failedHeadSha: F });
  });

  test('second pass after a verify_repair bounce still publishes', async () => {
    const repo = makeRepo({ local: N, remote: N, dirty: ['src/more.ts'] });
    const rows = [
      ...firstRoundRows(),
      {
        cause: 'ci_repair_fix_pushed',
        createdAt: new Date(3_000),
        metadata: JSON.stringify({ pushedSha: N }),
      },
    ];
    const r = await pushCiRepairFixIfDue(1, fakeDeps(repo, rows));
    expect(r.outcome).toBe('pushed');
    expect(repo.pushes).toHaveLength(1);
  });

  test('a stop before publishing does nothing', async () => {
    const repo = makeRepo({ cancelled: [true] });
    const r = await pushCiRepairFixIfDue(1, fakeDeps(repo));
    expect(r).toMatchObject({ outcome: 'canceled', proceed: true });
    expect(repo.pushes).toEqual([]);
    expect(repo.records).toEqual([]);
  });

  test('a stop landing right before the push withholds the push', async () => {
    const repo = makeRepo({ cancelled: [false, true] });
    const r = await pushCiRepairFixIfDue(1, fakeDeps(repo));
    expect(r.outcome).toBe('canceled');
    expect(repo.pushes).toEqual([]);
  });

  test('no open PR / worktree → target_unresolved, not proceeding', async () => {
    const repo = makeRepo();
    const deps = { ...fakeDeps(repo), resolveTarget: async () => null };
    expect(await pushCiRepairFixIfDue(1, deps)).toMatchObject({
      outcome: 'target_unresolved',
      proceed: false,
    });
  });

  test('worktree checked out on another branch → target_unresolved', async () => {
    const repo = makeRepo({ currentBranch: 'develop' });
    expect((await pushCiRepairFixIfDue(1, fakeDeps(repo))).outcome).toBe('target_unresolved');
    expect(repo.pushes).toEqual([]);
  });

  test('pre-save screen failure never commits or pushes', async () => {
    const repo = makeRepo({ preSaveOk: false });
    const r = await pushCiRepairFixIfDue(1, fakeDeps(repo));
    expect(r).toMatchObject({ outcome: 'presave_failed', proceed: false });
    expect(r.reason).toContain('secret=NG');
    expect(repo.local).toBe(F);
    expect(repo.pushes).toEqual([]);
  });

  test('commit failure leaves the fix unpublished', async () => {
    const repo = makeRepo({ commitFails: true });
    const r = await pushCiRepairFixIfDue(1, fakeDeps(repo));
    expect(r).toMatchObject({ outcome: 'commit_failed', proceed: false, dirtyCount: 1 });
    expect(repo.pushes).toEqual([]);
  });

  test('unreadable git (fetch fails) → git_unreadable', async () => {
    const repo = makeRepo({ fetchFails: true });
    expect((await pushCiRepairFixIfDue(1, fakeDeps(repo))).outcome).toBe('git_unreadable');
    expect(repo.pushes).toEqual([]);
  });

  test('non-fast-forward recovers with one merge of the remote and a second push', async () => {
    const repo = makeRepo({ remoteAhead: true });
    const r = await pushCiRepairFixIfDue(1, fakeDeps(repo));
    expect(r).toMatchObject({ outcome: 'pushed', pushedSha: MERGED });
    expect(repo.gitCalls.some((a) => a[0] === 'merge' && a[1] === '--no-edit')).toBe(true);
    expect(repo.pushes).toEqual([`${BRANCH}@${MERGED}`]);
  });

  test('merge conflict is aborted and reported as push_rejected', async () => {
    const repo = makeRepo({ remoteAhead: true, mergeConflicts: true });
    const r = await pushCiRepairFixIfDue(1, fakeDeps(repo));
    expect(r).toMatchObject({ outcome: 'push_rejected', proceed: false });
    expect(repo.gitCalls.some((a) => a[0] === 'merge' && a[1] === '--abort')).toBe(true);
    expect(repo.pushes).toEqual([]);
  });

  test('a push failure that is not non-fast-forward → push_failed', async () => {
    const repo = makeRepo({ pushError: 'Authentication failed' });
    expect(await pushCiRepairFixIfDue(1, fakeDeps(repo))).toMatchObject({
      outcome: 'push_failed',
      proceed: false,
    });
  });

  test('no diff: clean tree still at the failed SHA → ci_repair_no_diff, no push', async () => {
    const repo = makeRepo({ dirty: [] });
    const r = await pushCiRepairFixIfDue(1, fakeDeps(repo));
    expect(r).toMatchObject({ outcome: 'no_diff', proceed: true });
    expect(repo.pushes).toEqual([]);
    expect(repo.records.map((x) => x.cause)).toEqual(['ci_repair_no_diff']);
  });

  test('a fix the implementer already pushed is recorded without pushing again', async () => {
    const repo = makeRepo({ local: N, remote: N, dirty: [] });
    const r = await pushCiRepairFixIfDue(1, fakeDeps(repo));
    expect(r).toMatchObject({ outcome: 'pushed', pushedSha: N });
    expect(repo.pushes).toEqual([]);
  });
});

describe('blockCiRepairRound', () => {
  test('records ci_repair_publish_failed with the reason and blocks the task', async () => {
    const repo = makeRepo();
    const blocked: number[] = [];
    await blockCiRepairRound(
      1,
      { outcome: 'push_rejected', proceed: false, reason: 'conflict', failedHeadSha: F },
      { ...fakeDeps(repo), block: async (id) => void blocked.push(id) },
    );
    expect(blocked).toEqual([1]);
    expect(repo.records[0]).toMatchObject({
      cause: 'ci_repair_publish_failed',
      invariantViolation: true,
      fromStatus: 'in_progress',
      toStatus: 'in_progress',
    });
    expect(repo.records[0].metadata).toMatchObject({
      outcome: 'push_rejected',
      reason: 'conflict',
    });
  });

  test('a lost CAS on the block write keeps the record and does not throw', async () => {
    const repo = makeRepo();
    await blockCiRepairRound(
      1,
      { outcome: 'commit_failed', proceed: false },
      {
        ...fakeDeps(repo),
        block: async () => {
          throw new Error('Record to update not found');
        },
      },
    );
    expect(repo.records).toHaveLength(1);
  });
});
