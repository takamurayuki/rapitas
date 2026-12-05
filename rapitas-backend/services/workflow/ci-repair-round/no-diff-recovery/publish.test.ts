/**
 * CI-repair publication × no-diff recovery (task 1659) — the "implementer
 * changed nothing" path recovers before the verifier, and a round already
 * recovered by the question path keeps the verifier out.
 */
import { describe, expect, test } from 'bun:test';
import { publishCiRepairFixBeforeVerify, pushCiRepairFixIfDue } from '../ci-repair-publish';
import { F, N, fakeDeps, makeRepo, type FakeRepo } from '../ci-repair-publish.fixture';
import { recoverCiNoDiff, resumeRecoveryHold } from './recovery';
import { addRow, makeWorld, worldDeps, type World } from './recovery.test-support';

/** Publication deps whose recovery runs against the same transition log. */
function deps(repo: FakeRepo, w: World) {
  const blocked: number[] = [];
  const base = fakeDeps(repo, w.rows);
  return {
    blocked,
    ...base,
    record: async (input: Parameters<typeof base.record>[0]) => {
      await base.record(input);
      addRow(w, input.cause, input.metadata);
    },
    block: async (id: number) => void blocked.push(id),
    recover: async (id: number) => (await recoverCiNoDiff(id, worldDeps(w))).recovered,
    resumeRecovery: (id: number) => resumeRecoveryHold(id, worldDeps(w)),
  };
}

const world = (over: Partial<World> = {}) =>
  makeWorld({ prHead: F, run: { headSha: F, status: 'completed' }, ...over });

describe('publication of a no-diff round', () => {
  test('records no_diff, then re-runs, and neither verifies nor blocks', async () => {
    const repo = makeRepo({ dirty: [] });
    const w = world();
    const d = deps(repo, w);
    expect(await publishCiRepairFixBeforeVerify(1, d)).toBe(false);
    expect(d.blocked).toEqual([]);
    expect(w.reruns).toEqual(['900']);
    expect(w.rows.map((r) => r.cause).slice(-3)).toEqual([
      'ci_repair_no_diff',
      'ci_no_diff_rerun',
      'verify_awaiting_required_merge',
    ]);
  });

  test('nothing to recover: the verifier starts as before', async () => {
    const repo = makeRepo({ dirty: [] });
    const w = world({ checks: [] });
    expect(await publishCiRepairFixBeforeVerify(1, deps(repo, w))).toBe(true);
  });

  test('a crashing recovery keeps the previous no_diff result', async () => {
    const d = {
      ...deps(makeRepo({ dirty: [] }), world()),
      recover: () => Promise.reject(new Error('gh down')),
    };
    expect(await pushCiRepairFixIfDue(1, d)).toMatchObject({ outcome: 'no_diff', proceed: true });
  });

  test('a round recovered by the question path stays held even after another transition', async () => {
    const w = world();
    await recoverCiNoDiff(1, worldDeps(w));
    addRow(w, 'self_check_note');
    const repo = makeRepo({ dirty: [] });
    expect(await publishCiRepairFixBeforeVerify(1, deps(repo, w))).toBe(false);
    expect(repo.gitCalls).toEqual([]);
    expect(w.rows.at(-1)?.cause).toBe('verify_awaiting_required_merge');
    expect(w.reruns).toHaveLength(1);
  });

  test('a HEAD left behind by update-branch is no diff, not a fix to push', async () => {
    // The PR head (N) is the failed one; the worktree still sits on the older F.
    const repo = makeRepo({ local: F, remote: N, dirty: [] });
    const rows = [
      { cause: 'ci_repair', createdAt: new Date(1), metadata: JSON.stringify({ headSha: N }) },
    ];
    const base = fakeDeps(repo, rows);
    const d = {
      ...base,
      git: async (args: string[], cwd: string) =>
        args[0] === 'rev-list' ? '0\n' : base.git(args, cwd),
    };
    expect(await pushCiRepairFixIfDue(1, d)).toMatchObject({ outcome: 'no_diff' });
    expect(repo.pushAttempts).toBe(0);
    expect(repo.records.map((r) => r.cause)).toEqual(['ci_repair_no_diff']);
  });
});
