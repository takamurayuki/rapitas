/**
 * workflow-api-executor.verify-review.test
 *
 * Task 1689: a verify.md produced by an API agent goes through the same save as
 * the CLI path's HTTP PUT, so it reaches verify_done only after the independent
 * diff review. Setup and doubles: workflow-api-verify-review.test-support.
 */
import { describe, expect, test } from 'bun:test';
import {
  attemptVerifyRepair,
  commit,
  db,
  dir,
  enteredVerifyDone,
  reviewDiff,
  runFallbackJuryGate,
  seed,
  setupVerifyReviewHooks,
  state,
  task,
  verifierRun,
  verify,
} from '../../tests/helpers/workflow-api-verify-review.test-support';

setupVerifyReviewHooks();

describe('executeAPIAgent — verify.md goes through the independent review', () => {
  test('stays at in_progress during the review and reaches verify_done once it passes', async () => {
    const s = await seed();
    let during: string | null = null;
    state.onReview = async () => {
      during = (await task(s.taskId)).workflowStatus;
    };

    const result = await verify(s);

    expect(reviewDiff).toHaveBeenCalledTimes(1);
    expect(during as string | null).toBe('in_progress');
    expect((await task(s.taskId)).workflowStatus).toBe('verify_done');
    expect(commit).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ success: true, status: 'verify_done' });
    const run = await verifierRun(s.taskId);
    expect(run).toMatchObject({ status: 'completed', modelName: 'claude-opus-5-5' });
  }, 60_000);

  test('a failed review bounces without ever recording verify_done', async () => {
    const s = await seed();
    state.review = { verdict: 'fail', severity: 90, reasons: ['未実装'], findings: [] };

    const result = await verify(s);

    expect(reviewDiff).toHaveBeenCalledTimes(1);
    expect(attemptVerifyRepair).toHaveBeenCalledTimes(1);
    expect(await enteredVerifyDone(s.taskId)).toBe(0);
    expect((await task(s.taskId)).workflowStatus).toBe('plan_approved');
    expect(
      await db.workflowTransition.count({ where: { taskId: s.taskId, cause: 'verify_repair' } }),
    ).toBe(1);
    expect(commit.mock.calls.every(([p]) => p.verifyGateBlocked)).toBe(true);
    expect(result).toMatchObject({ success: true, status: 'plan_approved' });
  }, 60_000);

  test('a failed review with the repair budget spent blocks and reports failure', async () => {
    const s = await seed();
    state.review = { verdict: 'fail', severity: 90, reasons: ['未実装'], findings: [] };
    state.repairExhausted = true;

    const result = await verify(s);

    expect(await enteredVerifyDone(s.taskId)).toBe(0);
    expect((await task(s.taskId)).status).toBe('blocked');
    expect(result.success).toBe(false);
  }, 60_000);

  test('a review hold waits at in_progress and is not an execution failure', async () => {
    const s = await seed();
    state.review = { verdict: 'hold', severity: 80, reasons: ['判定不能'], findings: [] };

    const result = await verify(s);

    expect((await task(s.taskId)).haltReason).toBe('awaiting_review_decision');
    expect(await enteredVerifyDone(s.taskId)).toBe(0);
    expect(result).toMatchObject({ success: true, status: 'in_progress' });
  }, 60_000);

  test.each([
    ['unregistered', 'some-local-llm:3b'],
    ['unreported', null],
  ])(
    'a verifier model that is %s is held for a person',
    async (_label, model) => {
      const s = await seed();
      state.report = model;

      const result = await verify(s);

      expect((await task(s.taskId)).haltReason).toBe('awaiting_review_decision');
      expect(await enteredVerifyDone(s.taskId)).toBe(0);
      expect((await verifierRun(s.taskId)).modelName).toBe(model);
      expect(result).toMatchObject({ success: true, status: 'in_progress' });
    },
    60_000,
  );

  test('the API save and the CLI epilogue call the same diff review', async () => {
    const api = await seed();
    await verify(api);
    const cli = await seed();
    await db.workflowFile.create({
      data: {
        taskId: cli.taskId,
        fileType: 'verify',
        content: state.output,
        sha256: 'y',
        sizeBytes: 1,
      },
    });

    await runFallbackJuryGate({
      taskId: cli.taskId,
      currentWfStatus: 'in_progress',
      verifyContent: state.output,
      worktreePath: dir,
      actor: 'verifier',
      sessionId: 1,
    });

    expect(reviewDiff.mock.calls.map(([input]) => input.taskId)).toEqual([api.taskId, cli.taskId]);
  }, 60_000);
});
