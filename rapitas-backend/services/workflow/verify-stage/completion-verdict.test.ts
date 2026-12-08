/**
 * completion-verdict.test
 *
 * The one rule that decides whether a verifier run may be called 完了: only its
 * own finished stages followed by its own passed settle record.
 */
import { describe, expect, test } from 'bun:test';
import { judgeVerifyCompletion, type VerifyRecords } from './completion-verdict';
import type { VerifyStageResult } from './stage-types';

const stage = (
  order: number,
  result: VerifyStageResult | null,
  executionId: number | null = 7,
  reason: string | null = null,
) => ({
  executionId,
  stage: 'verification_gate' as const,
  result,
  reason,
  startedOrder: order,
  finishedOrder: result ? order + 1 : -1,
});
const settle = (
  order: number,
  outcome: 'passed' | 'failed' | 'held' | 'interrupted' = 'passed',
  executionId: number | null = 7,
  reason: string | null = null,
) => ({ executionId, outcome, reason, order });

const judge = (
  records: VerifyRecords | null,
  extra: Partial<Parameters<typeof judgeVerifyCompletion>[0]> = {},
) =>
  judgeVerifyCompletion({
    executionId: 7,
    executionStatus: 'completed',
    live: false,
    records,
    ...extra,
  });

const DONE = { stages: [stage(0, 'passed')], settles: [settle(2)] };

describe('judgeVerifyCompletion', () => {
  test('finished stages followed by a passed settle are done', () => {
    expect(judge(DONE)).toEqual({
      executionId: 7,
      state: 'done',
      live: false,
      readable: true,
      stop: null,
    });
  });

  test('completed verifier with no stages is checking', () => {
    expect(judge({ stages: [], settles: [] }).state).toBe('checking');
    expect(judge({ stages: [], settles: [settle(0)] }).state).toBe('checking');
  });

  test('previous run success does not complete a new run', () => {
    expect(judge(DONE, { executionId: 8 }).state).toBe('checking');
  });

  test('unattributed records never complete a run', () => {
    const records = { stages: [stage(0, 'passed', null)], settles: [settle(2, 'passed', null)] };
    expect(judge(records).state).toBe('checking');
    expect(judge(records, { executionId: null }).state).toBe('checking');
  });

  test('unreadable records are checking and say so', () => {
    expect(judge(null)).toMatchObject({ state: 'checking', readable: false });
  });

  test('live work is checking even over a passed settle', () => {
    expect(judge(DONE, { live: true })).toMatchObject({ state: 'checking', live: true });
  });

  test('an unfinished stage or a run that is not completed is never done', () => {
    const cut = { stages: [stage(0, 'passed'), stage(2, null)], settles: [settle(3)] };
    expect(judge(cut).state).toBe('checking');
    expect(judge(DONE, { executionStatus: 'failed' }).state).toBe('checking');
    expect(judge(DONE, { executionStatus: null }).state).toBe('checking');
  });

  test('stale settled record is checking', () => {
    const again = { stages: [stage(0, 'passed'), stage(3, 'passed')], settles: [settle(2)] };
    expect(judge(again).state).toBe('checking');
  });

  test('a lost settle write stays checking', () => {
    expect(judge({ stages: [stage(0, 'passed')], settles: [] }).state).toBe('checking');
  });

  test('same timestamp orders by record id', () => {
    // Orders are record positions: a settle written between a start and its finish is stale.
    const records = { stages: [stage(0, 'passed')], settles: [settle(0.5)] };
    expect(judge(records).state).toBe('checking');
  });

  test('a settle that did not pass is a stop naming the failed stage', () => {
    const records = {
      stages: [stage(0, 'failed', 7, 'lint'), stage(2, 'passed')],
      settles: [settle(4, 'failed', 7, '自動検証に失敗')],
    };
    expect(judge(records)).toMatchObject({
      state: 'stopped',
      stop: { stage: 'verification_gate', result: 'failed', reason: '自動検証に失敗' },
    });
  });

  test('without a settle, a last stage that did not go through is a stop', () => {
    const records = { stages: [stage(0, 'interrupted', 7, '途切れ')], settles: [] };
    expect(judge(records)).toMatchObject({
      state: 'stopped',
      stop: { result: 'interrupted', reason: '途切れ' },
    });
  });

  test('a passed settle outweighs an earlier non-blocking failure', () => {
    const records = {
      stages: [stage(0, 'failed'), stage(2, 'passed')],
      settles: [settle(4)],
    };
    expect(judge(records).state).toBe('done');
  });
});

describe('judgeVerifyCompletion — unreviewed stage', () => {
  test('an unreviewed last stage is not a stop', () => {
    const records = { stages: [stage(0, 'unreviewed')], settles: [] };
    expect(judge(records)).toMatchObject({ state: 'checking', stop: null });
  });

  test('an unreviewed stage with a passed settle is done', () => {
    const records = { stages: [stage(0, 'unreviewed')], settles: [settle(2)] };
    expect(judge(records)).toMatchObject({ state: 'done', stop: null });
  });

  test('a later failure is blamed on its stage, not on the unreviewed one', () => {
    const records = {
      stages: [stage(0, 'failed', 7, 'lint'), stage(2, 'unreviewed')],
      settles: [settle(4, 'failed')],
    };
    expect(judge(records).stop).toMatchObject({ reason: 'lint' });
  });
});
