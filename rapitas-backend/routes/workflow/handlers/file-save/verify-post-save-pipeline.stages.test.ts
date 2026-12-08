/**
 * verify-post-save-pipeline.stages.test
 *
 * The HTTP verify.md save records the diff review as a stage, from the
 * production entry runVerifyPostSaveAutomation.
 */
import { beforeEach, describe, expect, test } from 'bun:test';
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

const { currentVerifyStage, resetVerifyStageState } =
  await import('../../../../services/workflow/verify-stage/stage-recorder');
const { toVerifyReviewDisplay } = await import('../../../../services/workflow/verify-review-stage');

const stageRows = () =>
  appendEventMock.mock.calls
    .map(([e]) => e as { eventType: string; payload: Record<string, unknown> })
    .filter((e) => e.eventType.startsWith('verify_stage_'))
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
});
