/**
 * post-verify-entry.test
 *
 * From the production entries: settlePublication writes the delivery, and the
 * real handler, reviewFields and the card list read the state back.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';

type Row = { eventType: string; payload: Record<string, unknown> };
const rows: Row[] = [];
let taskRow = {
  status: 'in-progress',
  workflowStatus: 'verify_done',
  haltReason: null as string | null,
};
let readFails = false;
let lastCause: string | null = null;
const prismaMock = {
  task: { findUnique: async () => taskRow },
  workflowTransition: {
    findFirst: async () => (lastCause ? { cause: lastCause, metadata: null } : null),
  },
  timelineEvent: {
    findMany: async () => {
      if (readFails) throw new Error('down');
      return rows.map((r) => ({ eventType: r.eventType, payload: JSON.stringify(r.payload) }));
    },
  },
  developerModeConfig: { findUnique: async () => ({ id: 1 }) },
  agentSession: { findFirst: async () => ({ id: 2, mode: 'workflow-verifier' }) },
  agentExecution: { findFirst: async () => ({ id: 9, status: 'completed' }) },
};
const noop = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
mock.module('../../../config/logger', () => ({ createLogger: () => noop, logger: noop }));
mock.module('../../memory/timeline', () => ({
  appendEvent: async (e: Row) => {
    rows.push(e);
    return { id: rows.length };
  },
}));
mock.module('../../../config/database', () => ({ prisma: {} }));
mock.module('../../../config', () => ({ prisma: prismaMock }));
mock.module('../../../routes/workflow/core/workflow-helpers', () => ({
  VALID_FILE_TYPES: ['research', 'question', 'plan', 'verify'],
  resolveWorkflowDir: async () => ({
    task: { workflowStatus: 'verify_done', id: 4 },
    categoryId: null,
    themeId: null,
  }),
  getFileInfo: async () => ({ exists: false }),
}));
mock.module('../verify-round', () => ({ recordVerifyRoundInBackground: () => {} }));
mock.module('../../../routes/workflow/handlers/file-save', () => ({
  validateFileType: (t: string) => t,
  resolveTargetTask: async () => ({}),
  guardStatusTransition: async () => ({ ok: true }),
  guardParentSubtasksTerminal: async () => {},
  prepareAndPersistContent: async () => ({}),
  computeAndApplyStatusTransition: async () => ({}),
  runPhaseCriticGate: async () => ({}),
  runPlanPostProcessing: async () => ({}),
  runVerifyPostSaveAutomation: async () => ({}),
}));

const { settlePublication } = await import('./publication-settle');
const { flushVerifyStageWrites, resetVerifyStageState, traceVerifyStage } =
  await import('./stage-recorder');
const { readDeliveryDecided, resetDeliveryDecided } = await import('./delivery-decided');
const { readTaskStageRecords } = await import('./stage-query');
const { readPostVerify, resetVerifyReviewStage, markVerifyReviewDecided } =
  await import('../verify-review-stage');
const { attachPublicationStage } = await import('../../task/publication-stage-status');
const { trackPublication, resetPublicationActivity } =
  await import('../publish/publication-activity');
const { reviewFields } = await import('../../../routes/workflow/theme-auto-run-review-fields');
const { handleGetFiles } =
  await import('../../../routes/workflow/handlers/workflow-handlers-files');

const noChange = () => false;
const flags = (autoCommit: boolean, autoCreatePR: boolean, autoMergePR: boolean) => ({
  autoCommit,
  autoCreatePR,
  autoMergePR,
});
const publish = async (requested: ReturnType<typeof flags>, taskId = 4) => {
  await settlePublication(
    taskId,
    async () => ({
      requested,
      autoCommitResult: { success: true, filesChanged: 1 },
      autoPRResult: { success: true },
    }),
    noChange,
    async () => null,
  );
  await flushVerifyStageWrites();
};
const ok = (requested: ReturnType<typeof flags>) => ({
  requested,
  autoCommitResult: { success: true, filesChanged: 1 },
  autoPRResult: { success: true },
});
const INPUT = {
  merge: flags(true, true, true),
  pr: flags(true, true, false),
  commit: flags(true, false, false),
  none: flags(false, false, false),
};
const getFiles = () =>
  handleGetFiles({ params: { taskId: '4' }, set: { status: 200 } }) as Promise<{
    postVerify?: { state: string; running: boolean } | null;
  }>;

beforeEach(() => {
  rows.length = 0;
  readFails = false;
  lastCause = null;
  taskRow = { status: 'in-progress', workflowStatus: 'verify_done', haltReason: null };
  resetVerifyStageState();
  resetDeliveryDecided();
  resetVerifyReviewStage();
  resetPublicationActivity();
});

describe('post-verify entries', () => {
  test('settlePublication records delivery then state reads it', async () => {
    await publish(INPUT.pr);
    const settle = rows.find((r) => r.eventType === 'verify_stages_settled');
    expect(settle?.payload.delivery).toBe('pr');
    expect(typeof settle?.payload.publicationId).toBe('string');
    expect(await readPostVerify(4, null)).toEqual({
      state: 'pr_created_manual_merge',
      running: false,
    });
  });

  test('files handler returns postVerify for each delivery', async () => {
    const want = {
      merge: ['ci_waiting', true],
      pr: ['pr_created_manual_merge', false],
      commit: ['done', false],
      none: ['done_manual_commit', false],
    } as const;
    for (const mode of Object.keys(want) as (keyof typeof want)[]) {
      rows.length = 0;
      await publish(INPUT[mode]);
      const { postVerify } = await getFiles();
      expect([postVerify?.state, postVerify?.running]).toEqual([...want[mode]]);
    }
  });

  test('reviewFields includes postVerify', async () => {
    await publish(INPUT.merge);
    expect((await reviewFields(4)).postVerify?.state).toBe('ci_waiting');
  });

  test('row2 exhausted reads auto_merge_stopped', async () => {
    await publish(INPUT.merge);
    lastCause = 'auto_merge_exhausted';
    const stopped = { state: 'auto_merge_stopped', running: false };
    expect((await getFiles()).postVerify).toEqual(stopped);
    expect((await reviewFields(4)).postVerify).toEqual(stopped);
  });

  test('delivery and publicationId survive write and read back; old records read without them', async () => {
    await publish(INPUT.commit);
    const { settles } = await readTaskStageRecords(prismaMock as never, 4);
    expect(settles[0].delivery).toBe('commit');
    expect(settles[0].publicationId).toBeString();
    rows.length = 0;
    rows.push({
      eventType: 'verify_stages_settled',
      payload: { taskId: 4, executionId: 9, outcome: 'passed', reason: null },
    });
    const old = (await readTaskStageRecords(prismaMock as never, 4)).settles[0];
    expect([old.delivery, old.publicationId]).toEqual([undefined, undefined]);
    expect((await readPostVerify(4, null))?.state).toBe('ci_waiting');
  });

  test('commit mode replaces default while running, and memory is cleared after', async () => {
    const seen: (string | null | undefined)[] = [];
    await settlePublication(
      4,
      async () => {
        seen.push((await readPostVerify(4, null))?.state);
        return ok(INPUT.commit);
      },
      noChange,
      async () => 'commit',
    );
    // Before the mode is decided the default word shows; once decided it is committing.
    expect(seen).toEqual(['committing']);
    expect(readDeliveryDecided(4)).toBeUndefined();
  });

  test('before the policy is read a running publication shows the default word', async () => {
    let release = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const running = settlePublication(
      4,
      async () => ok(INPUT.commit),
      noChange,
      async () => {
        await gate;
        return 'commit';
      },
    );
    expect((await readPostVerify(4, null))?.state).toBe('pr_preparing');
    release();
    await running;
  });

  test('before the settle write stays in flight, after it the settle word', async () => {
    let state: string | undefined;
    await settlePublication(
      4,
      async () => {
        state = (await readPostVerify(4, null))?.state;
        return ok(INPUT.pr);
      },
      noChange,
      async () => 'pr',
    );
    expect(state).toBe('pr_preparing');
    await flushVerifyStageWrites();
    expect((await readPostVerify(4, null))?.state).toBe('pr_created_manual_merge');
  });

  test('policy resolve failure falls back and a throw still clears memory', async () => {
    await settlePublication(
      4,
      async () => ok(INPUT.merge),
      noChange,
      async () => {
        throw new Error('policy down');
      },
    );
    await expect(
      settlePublication(
        4,
        async () => Promise.reject(new Error('boom')),
        noChange,
        async () => 'pr',
      ),
    ).rejects.toThrow('boom');
    expect(readDeliveryDecided(4)).toBeUndefined();
  });

  test('classifier throw clears memory and still records a failed settle', async () => {
    await expect(
      settlePublication(
        4,
        async () => ({ requested: INPUT.commit, autoCommitResult: { success: false } }),
        () => {
          throw new Error('classifier broke');
        },
        async () => 'commit',
      ),
    ).rejects.toThrow('classifier broke');
    expect(readDeliveryDecided(4)).toBeUndefined();
    await flushVerifyStageWrites();
    expect(rows.find((r) => r.eventType === 'verify_stages_settled')?.payload.outcome).toBe(
      'failed',
    );
  });

  test('double publish keeps live delivery: A ending does not turn B into done', async () => {
    let releaseB = () => {};
    const bHeld = new Promise<void>((r) => (releaseB = r));
    let bStarted = () => {};
    const bIn = new Promise<void>((r) => (bStarted = r));
    const b = settlePublication(
      4,
      async () => {
        await traceVerifyStage(4, 'push', async () => {
          bStarted();
          await bHeld;
        });
        return ok(INPUT.commit);
      },
      noChange,
      async () => 'commit',
    );
    await bIn;
    await publish(INPUT.commit); // publication A starts and ends while B is in its push
    expect(await readPostVerify(4, null)).toEqual({ state: 'committing', running: true });
    releaseB();
    await b;
    await flushVerifyStageWrites();
    expect((await readPostVerify(4, null))?.state).toBe('done');
  });

  test('unrelated stalled write does not block the settle', async () => {
    const real = rows.push.bind(rows);
    let releaseOther = () => {};
    const stalled = new Promise<void>((r) => (releaseOther = r));
    const { recordStagesSettled } = await import('./stage-recorder');
    // A record of task 99 whose append never returns until released.
    mock.module('../../memory/timeline', () => ({
      appendEvent: async (e: Row) => {
        if ((e.payload as { taskId: number }).taskId === 99) await stalled;
        real(e);
        return { id: rows.length };
      },
    }));
    recordStagesSettled(99, 'passed');
    const done = await Promise.race([
      settlePublication(
        4,
        async () => ok(INPUT.commit),
        noChange,
        async () => null,
      ).then(() => 'finished'),
      new Promise((r) => setTimeout(() => r('blocked'), 1500)),
    ]);
    releaseOther();
    expect(done).toBe('finished');
  });

  test('attachPublicationStage sets postVerify only for live publication', async () => {
    type Row4 = { id: number; status: string; postVerify?: { state: string } | null };
    const idle: Row4[] = [{ id: 4, status: 'in-progress' }];
    await attachPublicationStage(prismaMock as never, idle);
    expect(idle[0].postVerify).toBeNull();
    const live: Row4[] = [{ id: 4, status: 'in-progress' }];
    await trackPublication(4, () =>
      settlePublication(
        4,
        async () => {
          await attachPublicationStage(prismaMock as never, live);
          return ok(INPUT.merge);
        },
        noChange,
        async () => 'merge',
      ),
    );
    expect(live[0].postVerify?.state).toBe('pr_preparing');
  });

  test('unreadable records still give a word while the review passed', async () => {
    markVerifyReviewDecided(4);
    readFails = true;
    expect((await readPostVerify(4, 'pending'))?.state).toBe('pr_preparing');
  });
});
