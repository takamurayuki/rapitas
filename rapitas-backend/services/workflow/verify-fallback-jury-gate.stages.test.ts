/**
 * verify-fallback-jury-gate.stages.test
 *
 * The CLI epilogue's jury records the diff review as a stage, from the
 * production entry runFallbackJuryGate; a reused verdict records nothing.
 */
import { beforeEach, describe, expect, test } from 'bun:test';
import {
  params,
  review,
  runFallbackJuryGate,
  sessionFindFirst,
  state,
} from './verify-fallback-jury-gate.fixture';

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

describe('runFallbackJuryGate — a review that did not happen', () => {
  const unknown = () => ({
    verdict: 'unknown',
    severity: 0,
    reasons: [],
    diffFingerprint: state.currentFp,
  });
  const run = async () => {
    const out = await runFallbackJuryGate(params());
    await flushVerifyStageWrites();
    return out;
  };

  test('an unanswered jury ends the stage as unreviewed', async () => {
    review.mockImplementation(async () => ({ ...unknown(), unavailableRisk: {} }));
    expect((await run()).stop).toBe(false);
    expect(stageRows()[1]).toMatchObject({ stage: 'diff_review', result: 'unreviewed' });
  });

  test('a thrown jury ends the stage as unreviewed', async () => {
    review.mockImplementation(async () => {
      throw new Error('jury crashed');
    });
    expect((await run()).stop).toBe(false);
    expect(stageRows()[1]).toMatchObject({ result: 'unreviewed' });
  });

  test('an empty diff ends the stage as skipped', async () => {
    review.mockImplementation(async () => unknown());
    expect((await run()).stop).toBe(false);
    expect(stageRows()[1]).toMatchObject({ result: 'skipped' });
  });

  test('no worktree records an unreviewed stage', async () => {
    sessionFindFirst.mockResolvedValueOnce(null);
    const out = await runFallbackJuryGate(params({ worktreePath: null }));
    await flushVerifyStageWrites();
    expect(out).toEqual({ stop: false, skipped: 'no_worktree' });
    expect(review).not.toHaveBeenCalled();
    expect(stageRows()).toMatchObject([
      { eventType: 'verify_stage_started', stage: 'diff_review' },
      { eventType: 'verify_stage_finished', stage: 'diff_review', result: 'unreviewed' },
    ]);
  });
});
