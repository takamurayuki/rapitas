/**
 * adversarial-review-record.test
 *
 * Pins what one adversarial review records (the timeline event's shape and
 * value sources, write order, failure handling) and that the production entry
 * point hands the FINAL verdict to it. Infrastructure is mocked at the module
 * boundary before import.
 */
import { describe, it, expect, mock, beforeEach } from 'bun:test';
import type { DiffReviewResult, JurorVerdict } from './adversarial-diff-review-verdict';
import type { TwoSeatRun } from './two-seat-jury-run';

type ReviewEvent = {
  eventType: string;
  actorType: string;
  correlationId: string;
  payload: Record<string, unknown> & { jurors: Array<Record<string, unknown>> };
};

const calls: string[] = [];
const appendEvent = mock((_e: unknown): Promise<unknown> => Promise.resolve({ id: 1 }));
const recordReviewCost = mock((_p: unknown): Promise<number> => Promise.resolve(0));
mock.module('../../memory/timeline', () => ({
  appendEvent,
  queryEvents: mock(async () => ({ events: [], total: 0 })),
}));
mock.module('./review-cost-record', () => ({ recordReviewCost }));

// Everything below only feeds the production entry point.
mock.module('../orchestrator/git-operations/core/diff-structured', () => ({
  getDiff: async () => [
    { filename: 'a.ts', status: 'M', additions: 1, deletions: 0, patch: '+line' },
  ],
}));
mock.module('../../workflow/workflow-file-utils', () => ({
  resolveWorkflowDir: async () => ({ dir: '/wf/1' }),
  readWorkflowFile: async () => 'plan content',
}));
mock.module('../../workflow/report-deliverable/report-body', () => ({
  readReportBody: async () => null,
}));
mock.module('../../task/task-resolver', () => ({ resolvePreferredBaseBranch: async () => null }));
mock.module('./jury-measurement-inputs', () => ({
  loadJuryMeasurementInputs: async () => ({
    measuredVerification: null,
    verifyClaim: null,
    stale: false,
  }),
}));
let entryRun: TwoSeatRun;
mock.module('./two-seat-jury-run', () => ({ runTwoSeatJury: async () => entryRun }));
mock.module('./review-post-filters', () => ({
  // Turns the jury's fail into a pass, so "final" and "raw" verdicts differ.
  applyReviewPostFilters: async (result: DiffReviewResult) => ({ ...result, verdict: 'pass' }),
}));
mock.module('../../../config/database', () => ({
  prisma: { task: { findUnique: async () => ({ title: 'Task', acceptanceCriteria: null }) } },
}));
mock.module('../../../config/logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
}));

const { recordAdversarialReview } = await import('./adversarial-review-record');
const { reviewDiffAdversarially } = await import('./adversarial-diff-review');

const PAYLOAD_KEYS = [
  'taskId',
  'form',
  'verdict',
  'severity',
  'jurors',
  'seats',
  'seating',
  'findings',
  'dispute',
  'followUp',
  'awaitingHuman',
  'unavailableRisk',
  'measuredInput',
  'measurementStale',
  'diffFingerprint',
  'panel',
];
const JUROR_KEYS = [
  'provider',
  'model',
  'seatId',
  'role',
  'verdict',
  'severity',
  'reasons',
  'unknownReason',
  'findings',
  'costUsd',
  'tokensUsed',
];

const juror = (over: Record<string, unknown> = {}): JurorVerdict =>
  ({
    provider: 'claude',
    model: 'm1',
    seatId: 'reviewer-1',
    role: 'reviewer',
    verdict: 'pass',
    severity: 0,
    reasons: [],
    usage: { costUsd: 0.5, tokensUsed: 10, startedAt: new Date(0), durationMs: 1 },
    ...over,
  }) as unknown as JurorVerdict;

const seats = (...ids: string[]) =>
  ids.map((seatId) => ({ seatId })) as unknown as TwoSeatRun['planned'];

function params(
  over: Partial<Parameters<typeof recordAdversarialReview>[0]> = {},
): Parameters<typeof recordAdversarialReview>[0] {
  return {
    taskId: 7,
    result: { verdict: 'fail', severity: 60, reasons: ['r'], judged: true },
    jurors: [juror()],
    run: {
      seating: { mode: 'single_vendor' } as unknown as TwoSeatRun['seating'],
      planned: seats('reviewer-1', 'reviewer-2'),
      asked: seats('reviewer-1'),
    },
    measured: { measuredVerification: 'ok', stale: false },
    diffFingerprint: 'fp',
    ...over,
  };
}

const lastEvent = () => (appendEvent.mock.calls as unknown as Array<[ReviewEvent]>).at(-1)![0];

beforeEach(() => {
  calls.length = 0;
  appendEvent.mockReset();
  appendEvent.mockImplementation(() => {
    calls.push('event');
    return Promise.resolve({ id: 1 });
  });
  recordReviewCost.mockReset();
  recordReviewCost.mockImplementation(() => {
    calls.push('cost');
    return Promise.resolve(1);
  });
});

describe('recordAdversarialReview', () => {
  it('writes the adversarial_review event with every payload and juror key', async () => {
    await recordAdversarialReview(params());
    const event = lastEvent();
    expect(event.eventType).toBe('adversarial_review');
    expect(event.actorType).toBe('system');
    expect(event.correlationId).toBe('task-7');
    expect(Object.keys(event.payload)).toEqual(PAYLOAD_KEYS);
    expect(Object.keys(event.payload.jurors[0])).toEqual(JUROR_KEYS);
    expect(event.payload).toMatchObject({
      taskId: 7,
      form: 'two_seat',
      verdict: 'fail',
      severity: 60,
      seats: [],
      findings: [],
      seating: { mode: 'single_vendor' },
      measuredInput: true,
      measurementStale: false,
      diffFingerprint: 'fp',
    });
    expect(event.payload.jurors[0]).toMatchObject({ costUsd: 0.5, tokensUsed: 10 });
  });

  it('uses the jurors argument, not result.jurors', async () => {
    const jurors = [juror({ model: 'from-argument' })];
    await recordAdversarialReview(
      params({
        jurors,
        result: {
          verdict: 'pass',
          severity: 0,
          reasons: [],
          judged: true,
          jurors: [juror({ model: 'from-result' })],
        },
      }),
    );
    expect(lastEvent().payload.jurors.map((j) => j.model)).toEqual(['from-argument']);
    expect(recordReviewCost.mock.calls[0][0]).toEqual({ taskId: 7, jurors, verdict: 'pass' });
  });

  it('summarises the panel, including a juror without a seatId or model', async () => {
    await recordAdversarialReview(
      params({
        jurors: [
          juror(),
          juror({ seatId: undefined, model: undefined, verdict: 'unknown', usage: undefined }),
        ],
      }),
    );
    expect(lastEvent().payload.panel).toEqual({
      planned: 2,
      asked: 1,
      judged: 1,
      rested: ['reviewer-2'],
    });
    expect(lastEvent().payload.jurors[1].costUsd).toBeUndefined();
  });

  it('records an empty panel and still calls the cost record', async () => {
    await recordAdversarialReview(
      params({ jurors: [], run: { seating: params().run.seating, planned: [], asked: [] } }),
    );
    expect(lastEvent().payload.jurors).toEqual([]);
    expect(lastEvent().payload.panel).toEqual({ planned: 0, asked: 0, judged: 0, rested: [] });
    expect(recordReviewCost).toHaveBeenCalledTimes(1);
  });

  it('marks a missing and a stale measurement', async () => {
    await recordAdversarialReview(
      params({ measured: { measuredVerification: null, stale: true } }),
    );
    expect(lastEvent().payload.measuredInput).toBe(false);
    expect(lastEvent().payload.measurementStale).toBe(true);
  });

  it('does not wait for the timeline write, and starts it before the cost', async () => {
    appendEvent.mockImplementation(() => {
      calls.push('event');
      return new Promise(() => {});
    });
    await recordAdversarialReview(params());
    expect(calls).toEqual(['event', 'cost']);
  });

  it('ignores a rejected timeline write and still records the cost', async () => {
    appendEvent.mockImplementation(() => Promise.reject(new Error('db down')));
    await recordAdversarialReview(params());
    expect(recordReviewCost).toHaveBeenCalledTimes(1);
  });

  it('lets a synchronous throw reach the caller', async () => {
    appendEvent.mockImplementation(() => {
      throw new Error('sync');
    });
    await expect(recordAdversarialReview(params())).rejects.toThrow('sync');
    expect(recordReviewCost).not.toHaveBeenCalled();
  });

  it('passes a rejected cost write to the caller, with the event already started', async () => {
    recordReviewCost.mockImplementation(() => Promise.reject(new Error('cost down')));
    await expect(recordAdversarialReview(params())).rejects.toThrow('cost down');
    expect(appendEvent).toHaveBeenCalledTimes(1);
  });

  it('waits for the cost record to finish', async () => {
    let release = () => {};
    recordReviewCost.mockImplementation(
      () => new Promise<number>((resolve) => (release = () => resolve(1))),
    );
    let done = false;
    const pending = recordAdversarialReview(params()).then(() => (done = true));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(done).toBe(false);
    release();
    await pending;
    expect(done).toBe(true);
  });
});

describe('reviewDiffAdversarially → recordAdversarialReview', () => {
  beforeEach(() => {
    const jurors = [juror({ verdict: 'fail', severity: 80 })];
    entryRun = {
      result: { verdict: 'fail', severity: 80, reasons: ['r'], judged: true, jurors },
      seating: { mode: 'single_vendor' } as unknown as TwoSeatRun['seating'],
      planned: seats('reviewer-1'),
      asked: seats('reviewer-1'),
    };
  });

  it('records the post-filtered verdict with the run jurors', async () => {
    const result = await reviewDiffAdversarially({ taskId: 7, worktreePath: '/wt' });
    expect(result.verdict).toBe('pass');
    expect(appendEvent).toHaveBeenCalledTimes(1);
    expect(recordReviewCost).toHaveBeenCalledTimes(1);
    expect(lastEvent().payload.verdict).toBe('pass');
    expect(lastEvent().payload.jurors.map((j) => j.verdict)).toEqual(['fail']);
    expect(lastEvent().payload.diffFingerprint).toBe(result.diffFingerprint);
    expect(recordReviewCost.mock.calls[0][0]).toMatchObject({ taskId: 7, verdict: 'pass' });
  });

  it('records neither the event nor the cost on a dry run', async () => {
    await reviewDiffAdversarially({ taskId: 7, worktreePath: '/wt', suppressEventLog: true });
    expect(appendEvent).not.toHaveBeenCalled();
    expect(recordReviewCost).not.toHaveBeenCalled();
  });
});
