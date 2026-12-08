/**
 * verify-fallback-jury-gate.stages.test
 *
 * The CLI epilogue's jury records the diff review as a stage, from the
 * production entry runFallbackJuryGate; a reused verdict records nothing.
 */
import { beforeEach, describe, expect, test } from 'bun:test';
import { params, review, runFallbackJuryGate, state } from './verify-fallback-jury-gate.fixture';

const { currentVerifyStage, flushVerifyStageWrites, resetVerifyStageState } =
  await import('./verify-stage/stage-recorder');

const stageRows = () =>
  [...state.timeline]
    .reverse()
    .filter((e) => e.eventType.startsWith('verify_stage_'))
    .map((e) => ({ eventType: e.eventType, ...e.payload }));

beforeEach(() => resetVerifyStageState());

describe('runFallbackJuryGate — diff review stage', () => {
  test('epilogue jury records diff review', async () => {
    let seen: string | null = null;
    review.mockImplementation(async () => {
      seen = currentVerifyStage(9);
      return { verdict: 'pass', severity: 0, reasons: [], diffFingerprint: state.currentFp };
    });

    await runFallbackJuryGate(params());
    await flushVerifyStageWrites();

    expect(seen as string | null).toBe('diff_review');
    expect(stageRows()).toMatchObject([
      { eventType: 'verify_stage_started', stage: 'diff_review', taskId: 9 },
      { eventType: 'verify_stage_finished', stage: 'diff_review', result: 'passed' },
    ]);
  });

  test('a failing jury ends the stage as stopped', async () => {
    review.mockImplementation(async () => ({
      verdict: 'fail',
      severity: 80,
      reasons: ['missing criterion'],
      diffFingerprint: state.currentFp,
    }));
    await runFallbackJuryGate(params());
    await flushVerifyStageWrites();
    expect(stageRows()[1]).toMatchObject({ result: 'stopped' });
  });

  test('a reused verdict records no second stage', async () => {
    await runFallbackJuryGate(params());
    await flushVerifyStageWrites();
    const before = stageRows().length;
    const again = await runFallbackJuryGate(params());
    await flushVerifyStageWrites();
    expect(again.skipped).toBe('already_reviewed');
    expect(stageRows()).toHaveLength(before);
  });
});
