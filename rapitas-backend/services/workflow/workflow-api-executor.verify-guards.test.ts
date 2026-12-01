/**
 * workflow-api-executor.verify-guards.test
 *
 * Task 1689: around the API path's verify.md review — the inherited worktree,
 * a refused or rejected save, and a stop. Setup and doubles:
 * workflow-api-verify-review.test-support.
 */
import { describe, expect, test } from 'bun:test';
import { ExecutionCancelledError } from '../agents/execution-cancelled-error';
import {
  attemptVerifyRepair,
  commit,
  db,
  dir,
  enteredVerifyDone,
  reserveVerifyReview,
  reviewDiff,
  seed,
  setupVerifyReviewHooks,
  state,
  task,
  verifierRun,
  verify,
} from '../../tests/helpers/workflow-api-verify-review.test-support';

setupVerifyReviewHooks();

describe('executeAPIAgent — worktree, refused saves and stop around the verify review', () => {
  test('the verifier session inherits the worktree and branch of the task', async () => {
    const s = await seed();

    await verify(s);

    const { session } = await verifierRun(s.taskId);
    expect(session).toMatchObject({ worktreePath: dir, branchName: 'feature/t1-api' });
    expect(reviewDiff.mock.calls[0]?.[0]).toMatchObject({ worktreePath: dir });
  }, 60_000);

  test('a task without a worktree follows the CLI rule and is not given one', async () => {
    const s = await seed({ worktree: false });

    await verify(s);

    expect((await verifierRun(s.taskId)).session.worktreePath).toBeNull();
    expect((await task(s.taskId)).workflowStatus).toBe('verify_done');
  }, 60_000);

  test('a save while another review is pending stores nothing and reports the live status', async () => {
    const s = await seed();
    const release = reserveVerifyReview(s.taskId);
    try {
      const result = await verify(s);

      expect(reviewDiff).not.toHaveBeenCalled();
      expect(await db.workflowFile.count({ where: { taskId: s.taskId, fileType: 'verify' } })).toBe(
        0,
      );
      expect(result).toMatchObject({ success: true, status: 'in_progress' });
    } finally {
      release?.();
    }
  }, 60_000);

  test('a rejected report (422) fails the execution without advancing', async () => {
    const s = await seed();
    state.output = '# ???????\n\n?????????? ?????????? ??????????';

    await expect(verify(s)).rejects.toThrow('文字化け');

    expect((await verifierRun(s.taskId)).status).toBe('failed');
    expect((await task(s.taskId)).workflowStatus).toBe('in_progress');
    expect(reviewDiff).not.toHaveBeenCalled();
  }, 60_000);

  test('a stop during the measured read prevents the bounce, review and commit', async () => {
    const s = await seed();
    let stopped = false;
    state.validation = { ok: false, missingSections: [], severity: 90, summary: '矛盾' };
    state.onMeasured = () => {
      stopped = true;
    };

    await expect(
      verify(s, () => {
        if (stopped) throw new ExecutionCancelledError('ownership revoked');
      }),
    ).rejects.toThrow('ownership revoked');

    expect(attemptVerifyRepair).not.toHaveBeenCalled();
    expect(reviewDiff).not.toHaveBeenCalled();
    expect(commit).not.toHaveBeenCalled();
    expect((await verifierRun(s.taskId)).status).toBe('cancelled');
  }, 60_000);

  test('a stop after the report passed validation prevents the review and commit', async () => {
    const s = await seed();
    let stopped = false;
    state.onMeasured = () => {
      stopped = true;
    };

    await expect(
      verify(s, () => {
        if (stopped) throw new ExecutionCancelledError('ownership revoked');
      }),
    ).rejects.toThrow('ownership revoked');

    expect(reviewDiff).not.toHaveBeenCalled();
    expect(commit).not.toHaveBeenCalled();
    expect(await enteredVerifyDone(s.taskId)).toBe(0);
  }, 60_000);
});
