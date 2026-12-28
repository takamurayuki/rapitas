/**
 * post-verify-state.test
 *
 * The coarse state after a passed diff review, from stage records and memory.
 */
import { describe, expect, test } from 'bun:test';
import {
  DELIVERY_TABLE,
  POST_VERIFY_RUNNING,
  deliveryOfRequested,
  type LandingMode,
} from './delivery-table';
import { derivePostVerifyState, type PostVerifyInput } from './post-verify-state';
import { VERIFY_STAGES, type VerifyStage, type VerifyStageResult } from './stage-types';

const base: PostVerifyInput = {
  taskStatus: 'in-progress',
  haltReason: null,
  gate: null,
  decided: true,
  live: true,
  records: { stages: [], settles: [] },
  delivery: null,
  awaitingCi: false,
};
const st = (
  stage: VerifyStage,
  result: VerifyStageResult | null,
  startedOrder: number,
  finishedOrder = result === null ? -1 : startedOrder + 1,
) => ({ stage, result, startedOrder, finishedOrder });
const state = (over: Partial<PostVerifyInput>) =>
  derivePostVerifyState({ ...base, ...over })?.state ?? null;

describe('derivePostVerifyState', () => {
  test('zero records after review shows pr_preparing', () => {
    expect(state({})).toBe('pr_preparing');
    expect(derivePostVerifyState(base)?.running).toBe(true);
  });

  test('unreadable records while live', () => {
    expect(state({ records: null, decided: false })).toBe('pr_preparing');
  });

  test('every running stage after diff_review is one of the three running words', () => {
    for (const stage of VERIFY_STAGES.filter((s) => s !== 'diff_review')) {
      const got = state({ records: { stages: [st(stage, null, 0)], settles: [] } });
      expect(['pr_preparing', 'ci_waiting']).toContain(got ?? 'none');
    }
  });

  test('diff review is not post-verify', () => {
    const records = { stages: [st('diff_review', null, 0)], settles: [] };
    expect(state({ records })).toBeNull();
    expect(state({ gate: 'held' })).toBeNull();
    expect(state({ gate: 'pending', decided: false })).toBeNull();
  });

  test('pr created while running is ci_waiting for merge, manual for pr', () => {
    const records = { stages: [st('pr_creation', 'passed', 0)], settles: [] };
    expect(state({ records })).toBe('ci_waiting');
    expect(state({ records, delivery: 'pr' })).toBe('pr_created_manual_merge');
    expect(derivePostVerifyState({ ...base, records, delivery: 'pr' })?.running).toBe(false);
  });

  test('stopped yields null', () => {
    for (const result of ['failed', 'stopped', 'held', 'interrupted'] as const) {
      const records = { stages: [st('push', result, 0)], settles: [] };
      expect(state({ records, live: false })).toBeNull();
    }
  });

  test('halt wins over settle', () => {
    const records = { stages: [], settles: [{ order: 3, outcome: 'passed' as const }] };
    expect(state({ records, haltReason: 'x', live: false })).toBeNull();
  });

  test('settle not passed', () => {
    const records = { stages: [], settles: [{ order: 3, outcome: 'failed' as const }] };
    expect(state({ records, live: false })).toBeNull();
  });

  test('terminal statuses', () => {
    expect(state({ taskStatus: 'done' })).toBe('done');
    expect(state({ taskStatus: 'cancelled' })).toBeNull();
  });

  test('legacy settle without delivery is read as merge', () => {
    const records = { stages: [], settles: [{ order: 3, outcome: 'passed' as const }] };
    expect(state({ records, live: false })).toBe('ci_waiting');
  });

  test('each delivery reads its own settle column', () => {
    for (const mode of Object.keys(DELIVERY_TABLE) as LandingMode[]) {
      const records = {
        stages: [],
        settles: [{ order: 3, outcome: 'passed' as const, delivery: mode }],
      };
      expect(state({ records, live: false })).toBe(DELIVERY_TABLE[mode].afterSettle);
    }
  });

  test('next publication after settle', () => {
    const records = {
      stages: [st('base_sync', null, 5)],
      settles: [{ order: 3, outcome: 'passed' as const, delivery: 'pr' as const }],
    };
    expect(state({ records })).toBe('pr_preparing');
  });

  test('commit mode is committing then done', () => {
    expect(state({ delivery: 'commit' })).toBe('committing');
    const records = {
      stages: [],
      settles: [{ order: 3, outcome: 'passed' as const, delivery: 'commit' as const }],
    };
    expect(state({ records, live: false })).toBe('done');
  });

  test('none mode is done_manual_commit and not running', () => {
    expect(derivePostVerifyState({ ...base, delivery: 'none' })).toEqual({
      state: 'done_manual_commit',
      running: false,
    });
  });

  test('awaiting CI with no records or memory (after a restart)', () => {
    expect(state({ decided: false, live: false, awaitingCi: true })).toBe('ci_waiting');
    expect(state({ decided: false, live: false })).toBeNull();
  });
});

test('an unknown delivery in a record reads as the default', () => {
  const records = {
    stages: [],
    settles: [
      { order: 3, outcome: 'passed' as const, delivery: 'future' as unknown as LandingMode },
    ],
  };
  expect(state({ records, live: false })).toBe('ci_waiting');
});

describe('publication ownership and the delivery table (task 1875 replan)', () => {
  test('other publication settle is ignored while a publication is live', () => {
    const records = {
      stages: [{ ...st('push', null, 5), publicationId: 'B' }],
      settles: [
        { order: 9, outcome: 'passed' as const, delivery: 'commit' as const, publicationId: 'A' },
      ],
    };
    expect(
      derivePostVerifyState({ ...base, records, livePublicationId: 'B', delivery: 'commit' }),
    ).toEqual({ state: 'committing', running: true });
  });

  test("another publication's stopped stage does not stop the live one", () => {
    const records = {
      stages: [
        { ...st('push', 'failed', 0), publicationId: 'A' },
        { ...st('base_sync', null, 5), publicationId: 'B' },
      ],
      settles: [],
    };
    expect(state({ records, livePublicationId: 'B' })).toBe('pr_preparing');
  });

  const FIXED = {
    merge: ['pr_preparing', 'ci_waiting', 'ci_waiting'],
    pr: ['pr_preparing', 'pr_created_manual_merge', 'pr_created_manual_merge'],
    commit: ['committing', 'committing', 'done'],
    none: ['done_manual_commit', 'done_manual_commit', 'done_manual_commit'],
  } as const;

  test('all twelve table cells match their fixed expectation', () => {
    for (const mode of Object.keys(FIXED) as (keyof typeof FIXED)[]) {
      const [inFlight, afterPr, afterSettle] = FIXED[mode];
      expect(DELIVERY_TABLE[mode]).toEqual({ inFlight, afterPrCreated: afterPr, afterSettle });
    }
  });

  test('running mark: only the three working states', () => {
    expect(POST_VERIFY_RUNNING).toEqual({
      pr_preparing: true,
      ci_waiting: true,
      committing: true,
      pr_created_manual_merge: false,
      done: false,
      done_manual_commit: false,
      auto_merge_stopped: false,
    });
  });

  test('deliveryOfRequested agrees with resolveLandingMode for every flag combination', async () => {
    const { resolveLandingMode } = await import('../automation-policy');
    for (const bits of Array.from({ length: 8 }, (_, i) => i)) {
      const flags = {
        autoCommit: !!(bits & 1),
        autoCreatePR: !!(bits & 2),
        autoMergePR: !!(bits & 4),
      };
      expect(deliveryOfRequested(flags)).toBe(resolveLandingMode(flags));
    }
  });
});
