/**
 * publication-settle.test
 *
 * A publication is recorded as passed only on positive evidence, and its records
 * carry the execution that owns them.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';

type Row = { eventType: string; payload: Record<string, unknown> };
const rows: Row[] = [];
let sessionMode = 'workflow-verifier';
let executionStatus = 'completed';
let lookupFails = false;
mock.module('../../memory/timeline', () => ({
  appendEvent: async (e: Row) => {
    rows.push(e);
    return { id: rows.length };
  },
}));
mock.module('../../../config/database', () => ({ prisma: {} }));
mock.module('../../../config', () => ({
  prisma: {
    developerModeConfig: {
      findUnique: async () => {
        if (lookupFails) throw new Error('db is down');
        return { id: 1 };
      },
    },
    agentSession: { findFirst: async () => ({ id: 2, mode: sessionMode }) },
    agentExecution: { findFirst: async () => ({ id: 9, status: executionStatus }) },
  },
}));

const { classifyPublication, settlePublication } = await import('./publication-settle');
const { withStageOwner } = await import('./stage-owner');
const { flushVerifyStageWrites, resetVerifyStageState } = await import('./stage-recorder');

const noChange = ({ filesChanged }: { filesChanged: number | undefined }) => filesChanged === 0;
const ALL = { autoCommit: true, autoCreatePR: true, autoMergePR: false };
const OK = {
  requested: ALL,
  autoCommitResult: { success: true, filesChanged: 2 },
  autoPRResult: { success: true },
};
const settles = () =>
  rows.filter((r) => r.eventType === 'verify_stages_settled').map((r) => r.payload);
const publish = async (result: Parameters<typeof classifyPublication>[0], taskId = 4) => {
  await settlePublication(taskId, async () => result, noChange);
  await flushVerifyStageWrites();
};

beforeEach(() => {
  rows.length = 0;
  sessionMode = 'workflow-verifier';
  executionStatus = 'completed';
  lookupFails = false;
  resetVerifyStageState();
});

describe('classifyPublication', () => {
  const outcome = (result: Parameters<typeof classifyPublication>[0]) =>
    classifyPublication(result, noChange).outcome;

  test('passed needs the requested commit and PR', () => {
    expect(outcome(OK)).toBe('passed');
    expect(outcome({ ...OK, autoPRResult: { success: false, error: 'auth' } })).toBe('failed');
    expect(outcome({ requested: ALL })).toBe('failed');
  });

  test('swallowed publish error is not settled as passed', () => {
    // runAutoCommitAndPR catches and returns what it had, possibly nothing.
    expect(outcome({})).toBe('failed');
    expect(outcome({ requested: ALL, autoCommitResult: OK.autoCommitResult })).toBe('failed');
  });

  test('stops, waits and blocks are not passes', () => {
    const { PUBLICATION_CANCELLED_ERROR } = cancelled;
    expect(outcome({ ...OK, error: PUBLICATION_CANCELLED_ERROR })).toBe('stopped');
    expect(outcome({ ...OK, outageWait: 'waiting' })).toBe('held');
    expect(outcome({ ...OK, outageWait: 'record_failed' })).toBe('failed');
    expect(
      outcome({
        ...OK,
        autoPRResult: { success: false, error: inFlight.PR_CREATION_IN_FLIGHT_ERROR },
      }),
    ).toBe('held');
    expect(outcome({ ...OK, verificationBlocked: true })).toBe('failed');
  });

  test('nothing to publish and disabled automation are passes', () => {
    expect(
      outcome({
        requested: ALL,
        autoCommitResult: { success: true, filesChanged: 0 },
        autoPRResult: { success: false, error: 'No commits between' },
      }),
    ).toBe('passed');
    expect(
      outcome({ requested: { autoCommit: false, autoCreatePR: false, autoMergePR: false } }),
    ).toBe('passed');
  });
});

const cancelled = await import('../publication-cancellation-guard');
const inFlight = await import('../pr-in-flight-wait');

describe('settlePublication', () => {
  test('a publication after a run settles for that completed execution', async () => {
    await publish(OK);
    expect(settles()).toMatchObject([{ taskId: 4, executionId: 9, outcome: 'passed' }]);
  });

  test('after-run publish never binds to a running execution', async () => {
    executionStatus = 'running';
    await publish(OK);
    sessionMode = 'workflow-implementer';
    executionStatus = 'completed';
    await publish(OK);
    lookupFails = true;
    await publish(OK);
    expect(settles().map((s) => s.executionId)).toEqual([null, null, null]);
  });

  test('an outer owner of the same task is kept, another task is not inherited', async () => {
    await withStageOwner(
      4,
      () => 31,
      () => publish(OK),
    );
    await withStageOwner(
      99,
      () => 31,
      () => publish(OK),
    );
    expect(settles().map((s) => s.executionId)).toEqual([31, 9]);
  });

  test('disabled automation leaves a skipped stage before the settle', async () => {
    await publish({ requested: { autoCommit: false, autoCreatePR: false, autoMergePR: false } });
    expect(rows.map((r) => [r.eventType, r.payload.executionId])).toEqual([
      ['verify_stage_started', 9],
      ['verify_stage_finished', 9],
      ['verify_stages_settled', 9],
    ]);
    expect(rows[1].payload).toMatchObject({ stage: 'pre_save_check', result: 'skipped' });
  });

  test('a throwing publication is recorded as failed and rethrown', async () => {
    await expect(
      settlePublication(
        4,
        async () => {
          throw new Error('boom');
        },
        noChange,
      ),
    ).rejects.toThrow('boom');
    await flushVerifyStageWrites();
    expect(settles()).toMatchObject([{ outcome: 'failed', reason: 'boom' }]);
  });
});

describe('settlePublication delivery', () => {
  const flagsFor = {
    merge: { autoCommit: true, autoCreatePR: true, autoMergePR: true },
    pr: ALL,
    commit: { autoCommit: true, autoCreatePR: false, autoMergePR: false },
    none: { autoCommit: false, autoCreatePR: false, autoMergePR: false },
  } as const;

  for (const [mode, requested] of Object.entries(flagsFor)) {
    test(`the settle record carries delivery ${mode} from what took effect`, async () => {
      await publish({
        requested,
        autoCommitResult: { success: true },
        autoPRResult: { success: true },
      });
      expect(settles()).toMatchObject([{ delivery: mode }]);
    });
  }

  test('the requested flags win over the early policy read', async () => {
    await settlePublication(
      4,
      async () => OK,
      noChange,
      async () => 'none',
    );
    await flushVerifyStageWrites();
    expect(settles()).toMatchObject([{ delivery: 'pr' }]);
  });
});

describe('settlePublication ownership', () => {
  test('classifier throw clears memory', async () => {
    const { readDeliveryDecided } = await import('./delivery-decided');
    await expect(
      settlePublication(
        4,
        async () => ({ requested: ALL, autoCommitResult: { success: false } }),
        () => {
          throw new Error('classifier broke');
        },
        async () => 'pr',
      ),
    ).rejects.toThrow('classifier broke');
    expect(readDeliveryDecided(4)).toBeUndefined();
    await flushVerifyStageWrites();
    expect(settles()).toMatchObject([{ outcome: 'failed' }]);
  });

  test('double publish keeps live delivery', async () => {
    const { readDeliveryDecided } = await import('./delivery-decided');
    let release = () => {};
    const held = new Promise<void>((r) => (release = r));
    let seenInside: string | null | undefined;
    const b = settlePublication(
      4,
      async () => {
        await held;
        seenInside = readDeliveryDecided(4)?.mode;
        return OK;
      },
      noChange,
      async () => 'commit',
    );
    await publish(OK); // another publication of the same task ends first
    release();
    await b;
    expect(seenInside).toBe('commit');
    expect(readDeliveryDecided(4)).toBeUndefined();
  });

  test('policy resolve failure falls back', async () => {
    await settlePublication(
      4,
      async () => OK,
      noChange,
      async () => {
        throw new Error('policy down');
      },
    );
    await flushVerifyStageWrites();
    expect(settles()).toMatchObject([{ outcome: 'passed', delivery: 'pr' }]);
  });
});
