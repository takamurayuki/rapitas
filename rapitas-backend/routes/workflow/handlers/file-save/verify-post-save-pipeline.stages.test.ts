/**
 * verify-post-save-pipeline.stages.test
 *
 * The HTTP verify.md save records the diff review as a stage, from the
 * production entry runVerifyPostSaveAutomation.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import {
  GATE_OPEN,
  appendEventMock,
  commitPrMock,
  params,
  resetPipelineDoubles,
  runVerifyPostSaveAutomation,
  stages,
  tick,
} from './verify-post-save-pipeline.fixture';

const { currentVerifyStage, flushVerifyStageWrites, resetVerifyStageState } =
  await import('../../../../services/workflow/verify-stage/stage-recorder');
mock.module('../../../../services/workflow/zero-diff-pr-completion', () => ({
  settleZeroDiffConflict: async () => 'completed',
}));
const { toVerifyReviewDisplay } = await import('../../../../services/workflow/verify-review-stage');

const stageRows = () =>
  appendEventMock.mock.calls
    .map(([e]) => e as { eventType: string; payload: Record<string, unknown> })
    .filter((e) => e.eventType.startsWith('verify_stage'))
    .map((e) => ({ eventType: e.eventType, ...e.payload }));

const PASS = { newStatus: 'verify_done', verifyGateBlocked: false, staleVerifyRequest: false };
const DONE = { newStatus: 'completed', taskMarkedDone: true, autoCommitPRResult: {} };

beforeEach(() => {
  resetPipelineDoubles();
  resetVerifyStageState();
});

describe('runVerifyPostSaveAutomation — diff review stage', () => {
  test('row1 diff review shows pending and records start', async () => {
    const run = runVerifyPostSaveAutomation(params(801));
    stages.gate.resolve(GATE_OPEN);
    await tick();

    expect(currentVerifyStage(801)).toBe('diff_review');
    expect(toVerifyReviewDisplay(801, 'pending')).toBe('pending');
    expect(stageRows()).toMatchObject([
      { eventType: 'verify_stage_started', stage: 'diff_review', taskId: 801 },
    ]);

    stages.review.resolve(PASS);
    stages.commitPr.resolve(DONE);
    await run;
  });

  test('http save records diff review then publish', async () => {
    const run = runVerifyPostSaveAutomation(params(802));
    stages.gate.resolve(GATE_OPEN);
    await tick();
    stages.review.resolve(PASS);
    await tick();

    expect(commitPrMock).toHaveBeenCalledTimes(1);
    expect(stageRows()[1]).toMatchObject({
      eventType: 'verify_stage_finished',
      stage: 'diff_review',
      result: 'passed',
    });
    stages.commitPr.resolve(DONE);
    await run;
  });

  test('http save records an unreviewed diff review', async () => {
    const run = runVerifyPostSaveAutomation(params(808));
    stages.gate.resolve(GATE_OPEN);
    await tick();
    const gapped = { ...PASS, reviewGap: { result: 'unreviewed' as const, reason: 'no jury' } };
    stages.review.resolve(gapped);
    await tick();

    expect(commitPrMock).toHaveBeenCalledTimes(1);
    expect(stageRows()[1]).toMatchObject({
      stage: 'diff_review',
      result: 'unreviewed',
      reason: 'no jury',
    });
    stages.commitPr.resolve(DONE);
    await run;
  });

  test('a review that stops the save ends the stage as stopped', async () => {
    const run = runVerifyPostSaveAutomation(params(803));
    stages.gate.resolve(GATE_OPEN);
    await tick();
    stages.review.resolve({ ...PASS, newStatus: 'plan_approved', verifyGateBlocked: true });
    await tick();
    stages.commitPr.resolve(DONE);
    await run;
    expect(stageRows()[1]).toMatchObject({ stage: 'diff_review', result: 'stopped' });
  });

  test('a conflict task skips the review and never shows it as under review', async () => {
    const run = runVerifyPostSaveAutomation(params(804));
    stages.gate.resolve({ ...GATE_OPEN, isConflictResolutionTask: true });
    await tick();
    stages.review.resolve(PASS);
    await tick();

    expect(stageRows()[1]).toMatchObject({ stage: 'diff_review', result: 'skipped' });
    expect(toVerifyReviewDisplay(804, 'pending')).toBe('checking');
    stages.commitPr.resolve(DONE);
    await run;
  });

  test('a review that never runs records no stage', async () => {
    const run = runVerifyPostSaveAutomation(params(805));
    stages.gate.resolve({ ...GATE_OPEN, verifyGateBlocked: true });
    await tick();
    stages.review.resolve({ ...PASS, verifyGateBlocked: true });
    await tick();
    stages.commitPr.resolve(DONE);
    await run;
    expect(stageRows()).toEqual([]);
  });

  test('http save stages carry the receipt execution id', async () => {
    const input = params(806);
    const run = runVerifyPostSaveAutomation({
      ...input,
      completionReceipt: { ...input.completionReceipt, executionId: 77 } as never,
    });
    stages.gate.resolve(GATE_OPEN);
    await tick();
    stages.review.resolve(PASS);
    stages.commitPr.resolve(DONE);
    await run;
    await flushVerifyStageWrites();
    expect(stageRows().map((r) => (r as { executionId?: number }).executionId)).toEqual([77, 77]);
  });

  test('zero-diff completion records a settle', async () => {
    const input = params(807);
    const run = runVerifyPostSaveAutomation({
      ...input,
      completionReceipt: { ...input.completionReceipt, executionId: 78 } as never,
    });
    stages.gate.resolve({ ...GATE_OPEN, zeroDiffTarget: { prNumber: 1 } } as never);
    expect((await run).taskMarkedDone).toBe(true);
    await flushVerifyStageWrites();
    expect(stageRows()).toMatchObject([
      { eventType: 'verify_stage_started', stage: 'pr_creation', executionId: 78 },
      { eventType: 'verify_stage_finished', result: 'skipped', executionId: 78 },
      { eventType: 'verify_stages_settled', outcome: 'passed', executionId: 78 },
    ]);
  });
});
