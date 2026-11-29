/**
 * self-check-block.test
 *
 * Task 1583, verification round 1 F1 and plan review 3: when the handoff
 * cannot be evaluated or applied, the task fails closed — the running queue
 * item is released (the runner withdraws) and the task is blocked — instead of
 * going on to the verifier. Each step is tried on its own, so a failed
 * status re-read does not skip the release or the block.
 */
import { describe, expect, mock, test } from 'bun:test';

mock.module('../../../config/logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
}));

const { failClosedHandoff, SELF_CHECK_UNAVAILABLE_CAUSE } = await import('./self-check-block');
const { applySelfCheckHandoff } = await import('./self-check-apply');
import type { FailClosedDeps } from './self-check-block';
import type { SelfCheckDeps } from './self-check-apply';

function blockDeps(over: Partial<FailClosedDeps> = {}) {
  const calls = { read: 0, record: [] as string[], release: [] as string[], block: 0 };
  const deps: FailClosedDeps = {
    readWorkflowStatus: async () => {
      calls.read++;
      return 'in_progress';
    },
    record: async (input) => {
      calls.record.push(input.cause);
    },
    releaseQueueItem: async (_t, stage) => {
      calls.release.push(stage);
    },
    block: async () => {
      calls.block++;
    },
    ...over,
  };
  return { deps, calls };
}

describe('failClosedHandoff', () => {
  test('in_progress → recorded, queue item released, task blocked', async () => {
    const { deps, calls } = blockDeps();
    await failClosedHandoff(1, 'hold', new Error('x'), deps);
    expect(calls.record).toEqual([SELF_CHECK_UNAVAILABLE_CAUSE]);
    expect(calls.release).toEqual(['hold']);
    expect(calls.block).toBe(1);
  });

  test('another status (a stop moved it) → nothing is written', async () => {
    const { deps, calls } = blockDeps({ readWorkflowStatus: async () => 'plan_approved' });
    await failClosedHandoff(1, 'hold', new Error('x'), deps);
    expect(calls).toMatchObject({ record: [], release: [], block: 0 });
  });

  test('the re-read throws → release and block are still tried (review 3)', async () => {
    const { deps, calls } = blockDeps({
      readWorkflowStatus: async () => {
        throw new Error('db');
      },
    });
    await failClosedHandoff(1, 'evaluate', new Error('x'), deps);
    expect(calls.release).toEqual(['evaluate']);
    expect(calls.block).toBe(1);
    expect(calls.record).toEqual([SELF_CHECK_UNAVAILABLE_CAUSE]);
  });

  test('re-read and release both throw → block is still tried', async () => {
    const { deps, calls } = blockDeps({
      readWorkflowStatus: async () => {
        throw new Error('db');
      },
      releaseQueueItem: async () => {
        throw new Error('db');
      },
    });
    await failClosedHandoff(1, 'evaluate', new Error('x'), deps);
    expect(calls.block).toBe(1);
  });

  test('a lost block CAS is retried once more', async () => {
    let tries = 0;
    const { deps } = blockDeps({
      block: async () => {
        tries++;
        if (tries === 1) throw new Error('cas');
      },
    });
    await failClosedHandoff(1, 'hold', new Error('x'), deps);
    expect(tries).toBe(2);
  });

  test('everything fails → returns without throwing', async () => {
    const boom = async () => {
      throw new Error('db');
    };
    const deps: FailClosedDeps = {
      readWorkflowStatus: boom,
      record: boom,
      releaseQueueItem: boom,
      block: boom,
    };
    await expect(failClosedHandoff(1, 'hold', new Error('x'), deps)).resolves.toBeUndefined();
  });
});

function handoffDeps(over: Partial<SelfCheckDeps>): SelfCheckDeps {
  return {
    readTask: async () => ({
      title: 'T',
      workflowStatus: 'in_progress',
      acceptanceCriteria: null,
      description: null,
    }),
    findWorktree: async () => '/wt',
    latestJob: async () => ({
      runId: 'r1',
      status: 'completed',
      ok: false,
      unverifiable: false,
      fingerprintAtFinish: 'fp',
    }),
    loadRecord: async () => null,
    currentFingerprint: async () => 'fp',
    causesNewestFirst: async () => [],
    entryStatus: async () => 'plan_approved',
    casStatus: async () => true,
    writeQuestion: async () => {},
    recordTransition: async () => {},
    latestExecutionId: async () => null,
    resumeRunner: async () => {},
    ...over,
  };
}

describe('applySelfCheckHandoff fails closed (F1)', () => {
  const boom = async (): Promise<never> => {
    throw new Error('db');
  };
  test.each([
    ['entryStatus throws', { entryStatus: boom }, 'hold'],
    ['casStatus throws', { casStatus: boom }, 'hold'],
    ['the evaluation throws', { latestJob: boom }, 'evaluate'],
    ['readTask throws', { readTask: boom }, 'evaluate'],
  ] as const)('%s with a failed machine check → stop, failed closed', async (_l, over, stage) => {
    const stages: string[] = [];
    const verdict = await applySelfCheckHandoff(
      1,
      handoffDeps(over as Partial<SelfCheckDeps>),
      async (_t, s) => {
        stages.push(s);
      },
    );
    expect(verdict).toBe('stop');
    expect(stages).toEqual([stage]);
  });

  test('ready and in_progress → proceed, nothing failed closed', async () => {
    const stages: string[] = [];
    const verdict = await applySelfCheckHandoff(
      1,
      handoffDeps({
        readTask: async () => ({
          title: 'T',
          workflowStatus: 'verify_done',
          acceptanceCriteria: null,
          description: null,
        }),
      }),
      async (_t, s) => {
        stages.push(s);
      },
    );
    expect(verdict).toBe('proceed');
    expect(stages).toEqual([]);
  });

  test('a fail-closed callback that throws still yields stop', async () => {
    const verdict = await applySelfCheckHandoff(1, handoffDeps({ entryStatus: boom }), boom);
    expect(verdict).toBe('stop');
  });
});
