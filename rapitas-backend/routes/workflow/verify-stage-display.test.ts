/**
 * verify-stage-display.test
 *
 * What the three APIs report while the post-verify stages run: the workflow
 * files response, the theme auto-run state and the execution status, plus the
 * mark the CLI executor holds for a verifier run.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { Elysia } from 'elysia';

const noop = { info: () => {}, error: () => {}, warn: () => {}, debug: () => {} };
mock.module('../../config/logger', () => ({
  createLogger: () => noop,
  logger: { ...noop, child: () => noop },
}));

type Event = { eventType: string; correlationId: string; payload: string; createdAt: Date };
let events: Event[] = [];
let recordsUnreadable = false;
/** One-shot: runs after the rows were taken and before they are returned. */
let whileReading: (() => Promise<void>) | null = null;
let workflowStatus = 'in_progress';
let sessionMode = 'workflow-verifier';
let executionStatus = 'completed';
let executionId = 7;

const prisma = {
  task: {
    findUnique: async () => ({
      id: 42,
      title: 'task',
      status: 'in-progress',
      workflowStatus,
      workflowMode: 'standard',
      haltReason: null,
    }),
    findMany: async () => [],
    count: async () => 0,
  },
  timelineEvent: {
    findMany: async () => {
      if (recordsUnreadable) throw new Error('database is locked');
      const taken = [...events];
      const hook = whileReading;
      whileReading = null;
      await hook?.();
      return taken;
    },
  },
  developerModeConfig: {
    findUnique: async () => ({
      id: 1,
      agentSessions: [
        {
          id: 5,
          status: 'active',
          mode: sessionMode,
          createdAt: new Date(0),
          agentExecutions: [{ id: executionId, status: executionStatus, output: 'done' }],
        },
      ],
    }),
  },
  agentSession: {
    findFirst: async () => ({ createdAt: new Date(0) }),
    create: async () => ({ id: 5 }),
  },
  gitHubPullRequest: { findFirst: async () => null },
  agentExecution: {
    findFirst: async () => ({ id: executionId, status: executionStatus }),
    findMany: async () => [],
    findUnique: async ({ where }: { where: { id: number } }) => ({
      status: 'completed',
      session: {
        mode: 'workflow-verifier',
        config: { taskId: where.id === 999 ? 1 : 42 },
      },
    }),
  },
};
mock.module('../../config', () => ({ prisma }));
mock.module('../../config/database', () => ({ prisma }));
mock.module('../../services/memory/timeline', () => ({
  appendEvent: async (e: {
    eventType: string;
    correlationId: string;
    payload: Record<string, unknown>;
  }) => {
    events.push({ ...e, payload: JSON.stringify(e.payload), createdAt: new Date() });
    return { id: events.length };
  },
}));
mock.module('../../services/agents/agent-worker-manager', () => ({
  AgentWorkerManager: { getInstance: () => ({ getQuestionTimeoutInfoAsync: async () => null }) },
}));

// GET /tasks/:taskId/files
mock.module('./core/workflow-helpers', () => ({
  VALID_FILE_TYPES: ['research', 'question', 'plan', 'verify'],
  resolveWorkflowDir: async () => ({ task: { workflowStatus }, categoryId: 1, themeId: 2 }),
  getFileInfo: async (_id: number, type: string) => ({ type, exists: false }),
}));
mock.module('./handlers/file-save', () => ({
  validateFileType: () => 'verify',
  resolveTargetTask: async () => ({}),
  guardStatusTransition: async () => ({ ok: true }),
}));
mock.module('./handlers/file-save/save-pipeline', () => ({ saveGuardedFile: async () => ({}) }));
mock.module('../../services/workflow/verify-save-port', () => ({
  registerVerifyFileSaver: () => {},
}));

// GET /themes/:id/auto-run
mock.module('../../services/workflow/auto-run/theme-auto-run-service', () => ({
  getOrCreateAutoRun: async () => ({ currentTaskId: 42, companionTasksJson: null }),
  startAutoRun: async () => ({}),
  pauseAutoRun: async () => ({}),
  stopAutoRun: async () => ({}),
  toPublicAutoRunState: () => ({}),
}));
mock.module('../../services/workflow/auto-run/theme-auto-run-scheduler', () => ({
  ThemeAutoRunScheduler: { getInstance: () => ({}) },
}));
mock.module('../../services/workflow/auto-run/theme-pause-inflight', () => ({
  describePauseScope: async () => ({}),
}));
mock.module('../../services/workflow/auto-run/auto-run-rework-summary', () => ({
  loadReworkSummary: async () => null,
}));
mock.module('../../services/observability', () => ({ logCycleEvent: () => {} }));
mock.module('../../services/scheduling/auto-restart-merged-code/restart-wait', () => ({
  isRestartWaitActive: () => false,
}));
mock.module('./theme-auto-run-waits', () => ({ loadThemeWaits: async () => ({}) }));

// executeCLIAgent
let epilogueProbe: () => Promise<void> = async () => {};
mock.module('../../services/agents/agent-orchestrator', () => ({
  AgentOrchestrator: {
    getInstance: () => ({ executeTask: async () => ({ success: true, output: '' }) }),
  },
}));
mock.module('../../services/task/task-resolver', () => ({
  resolveTaskWithTheme: async () => ({}),
}));
mock.module('../../services/workflow/workflow-cli-executor-worktree', () => ({
  resolveExecutionWorkdir: async () => ({ effectiveWorkDir: '/wt' }),
}));
mock.module('../../services/workflow/resume-prompt/resume-prompt-select', () => ({
  selectExecutionPrompt: async () => ({ prompt: 'p', mode: 'full', commit: async () => {} }),
}));
mock.module('../../services/workflow/workflow-agents-md-context', () => ({
  readAgentsMdConstraints: () => null,
}));
mock.module('../../services/workflow/workflow-cli-executor-epilogue', () => ({
  harvestInvestigationOutput: async () => {},
  runPhaseEpilogue: async () => {
    await epilogueProbe();
    return { effectiveSuccess: true, phaseStatus: 'completed' };
  },
}));
mock.module('../../services/workflow/workflow-cli-executor-postprocess', () => ({
  runPostProcessing: async () => {},
}));
mock.module('../../services/workflow/phase-session-resume', () => ({
  resolvePhaseResumeDecision: async () => ({ sessionId: null }),
}));
mock.module('../../services/workflow/workflow-cli-executor-session', () => ({
  finalizeAgentSession: async () => {},
}));

const { handleGetFiles } = await import('./handlers/workflow-handlers-files');
const { themeAutoRunRoutes } = await import('./theme-auto-run');
const { statusRoute } = await import('../agents/execution/routes/status-route');
const { executeCLIAgent } = await import('../../services/workflow/workflow-cli-executor');
const recorder = await import('../../services/workflow/verify-stage/stage-recorder');
const { flushVerifyStageWrites, hasVerifyStageWork, resetVerifyStageState, traceVerifyStage } =
  recorder;
const { withStageOwner } = await import('../../services/workflow/verify-stage/stage-owner');
const { markVerifyReviewDecided, resetVerifyReviewStage } =
  await import('../../services/workflow/verify-review-stage');
const { reserveVerifyReview, resetVerifyReviewReservations } =
  await import('../../services/workflow/verify-review-pending');
const { trackPublication, resetPublicationActivity } =
  await import('../../services/workflow/publish/publication-activity');

type Stage = Parameters<typeof traceVerifyStage>[1];
type Reported = { verifyReview?: string | null; verifyStop?: unknown };

const files = async (): Promise<Reported> =>
  handleGetFiles({ params: { taskId: '42' }, set: { status: 200 } });
const autoRun = async () => {
  const res = await themeAutoRunRoutes.handle(new Request('http://localhost/themes/2/auto-run'));
  return (await res.json()) as { currentTask: Reported; activeTasks: Reported[] };
};
const executionStatusOf = async (search = '') => {
  const app = new Elysia().use(statusRoute);
  const url = `http://localhost/tasks/42/execution-status${search}`;
  const res = await app.handle(new Request(url));
  return (await res.json()) as {
    executionStatus: string;
    verifyCompletion?: {
      executionId: number | null;
      state: string;
      live: boolean;
      readable: boolean;
    } | null;
    verifyStages?: { stage: string; result: string | null }[];
  };
};

/** Run `check` while `stage` is running. */
async function during(stage: Stage, check: () => Promise<void>) {
  let release!: () => void;
  // As in production, the stage belongs to the run being reported.
  const running = withStageOwner(
    42,
    () => executionId,
    () => traceVerifyStage(42, stage, () => new Promise<void>((r) => (release = r))),
  );
  await new Promise((r) => setTimeout(r, 0));
  await check();
  release();
  await running;
  await flushVerifyStageWrites();
}

beforeEach(() => {
  events = [];
  workflowStatus = 'in_progress';
  sessionMode = 'workflow-verifier';
  executionStatus = 'completed';
  executionId = 7;
  epilogueProbe = async () => {};
  resetVerifyStageState();
  resetVerifyReviewStage();
  resetVerifyReviewReservations();
  resetPublicationActivity();
});

describe('files and auto-run report stage display', () => {
  const expectBoth = async (value: string) => {
    expect((await files()).verifyReview).toBe(value);
    const state = await autoRun();
    expect(state.currentTask.verifyReview).toBe(value);
    expect(state.activeTasks[0].verifyReview).toBe(value);
  };

  test('row2 gate shows checking, never pending', async () => {
    reserveVerifyReview(42);
    await during('verification_gate', () => expectBoth('checking'));
    markVerifyReviewDecided(42);
    await expectBoth('checking');
  });

  test('row3 base sync shows syncing', async () => {
    workflowStatus = 'verify_done';
    for (const stage of ['base_sync', 'base_sync_gate', 'reverification_gate'] as const) {
      await during(stage, () => expectBoth('syncing'));
    }
  });

  test('row4 push and pr creation show publishing', async () => {
    workflowStatus = 'verify_done';
    for (const stage of ['push', 'pr_creation'] as const) {
      await during(stage, () => expectBoth('publishing'));
    }
  });

  test('a publication between two stages still shows checking', async () => {
    workflowStatus = 'verify_done';
    let release!: () => void;
    const publication = trackPublication(42, () => new Promise<void>((r) => (release = r)));
    await expectBoth('checking');
    release();
    await publication;
  });

  // A retry or a zero-diff save publishes without a jury, so no pass is remembered.
  test('a publication still at in_progress never shows the diff review', async () => {
    reserveVerifyReview(42);
    await expectBoth('pending');
    let release!: () => void;
    const publication = trackPublication(42, () => new Promise<void>((r) => (release = r)));
    await expectBoth('checking');
    await during('diff_review', () => expectBoth('pending'));
    release();
    await publication;
  });

  test('row5 failed stage shows name and reason', async () => {
    await traceVerifyStage(
      42,
      'verification_gate',
      async () => null,
      () => ({
        result: 'failed',
        reason: 'typecheck=NG',
      }),
    );
    await flushVerifyStageWrites();
    const stop = { stage: 'verification_gate', result: 'failed', reason: 'typecheck=NG' };
    expect((await files()).verifyStop).toEqual(stop);
    expect((await autoRun()).currentTask.verifyStop).toEqual(stop);
    expect((await autoRun()).activeTasks[0].verifyStop).toEqual(stop);
  });

  test('no stages keeps legacy display and log', async () => {
    expect(await files()).toMatchObject({ verifyReview: null, verifyStop: null });
    const state = await autoRun();
    expect(state.currentTask).not.toHaveProperty('verifyReview');
    expect(state.currentTask).not.toHaveProperty('verifyStop');
    expect(await executionStatusOf()).toMatchObject({
      executionStatus: 'completed',
      verifyStages: [],
    });
  });
});

describe('GET /tasks/:id/execution-status', () => {
  test('completed verifier stays running while publishing', async () => {
    await during('pr_creation', async () => {
      const body = await executionStatusOf();
      expect(body.executionStatus).toBe('running');
      expect(body.verifyStages).toMatchObject([{ stage: 'pr_creation', result: null }]);
    });
    const after = await executionStatusOf();
    expect(after.executionStatus).toBe('completed');
    expect(after.verifyStages).toMatchObject([{ stage: 'pr_creation', result: 'passed' }]);
  });

  test('execution-status reports an unreviewed stage', async () => {
    await withStageOwner(
      42,
      () => executionId,
      () => recorder.recordUnreviewedStage(42, 'no jury'),
    );
    await flushVerifyStageWrites();
    const body = await executionStatusOf();
    expect(body.verifyStages).toMatchObject([{ stage: 'diff_review', result: 'unreviewed' }]);
    expect(body.verifyCompletion?.state).toBe('checking');
  });

  // The log must not say 完了 just because the stage records cannot be read.
  test('unreadable stage records keep a busy verifier running', async () => {
    await during('pr_creation', async () => {
      recordsUnreadable = true;
      const body = await executionStatusOf();
      recordsUnreadable = false;
      expect(body).toMatchObject({ executionStatus: 'running', verifyStages: [] });
    });
  });

  test('other roles and failed runs are left as they are', async () => {
    await during('pr_creation', async () => {
      executionStatus = 'failed';
      expect((await executionStatusOf()).executionStatus).toBe('failed');
      executionStatus = 'completed';
      sessionMode = 'workflow-implementer';
      const body = await executionStatusOf();
      expect(body.executionStatus).toBe('completed');
      expect(body.verifyStages).toEqual([]);
    });
  });
});

describe('execution-status verdict', () => {
  const publishAs = async (id: number) => {
    await withStageOwner(
      42,
      () => id,
      async () => {
        await traceVerifyStage(42, 'pr_creation', async () => null);
        recorder.recordStagesSettled(42, 'passed');
      },
    );
    await flushVerifyStageWrites();
  };

  test('api reports checking for a new run over old success records', async () => {
    await publishAs(7);
    expect((await executionStatusOf()).verifyCompletion).toMatchObject({
      executionId: 7,
      state: 'done',
    });
    executionId = 8;
    const body = await executionStatusOf();
    expect(body.verifyCompletion).toMatchObject({ executionId: 8, state: 'checking' });
    expect(body.verifyStages).toEqual([]);
  });

  test('an older run is judged by its own records when asked for', async () => {
    await publishAs(7);
    executionId = 8;
    const older = await executionStatusOf('?verifyExecutionId=7');
    expect(older.verifyCompletion).toMatchObject({ executionId: 7, state: 'done' });
    expect(older.verifyStages).toMatchObject([{ stage: 'pr_creation' }]);
    // Another task's execution proves nothing.
    const foreign = await executionStatusOf('?verifyExecutionId=999');
    expect(foreign.verifyCompletion).toMatchObject({ executionId: null, state: 'checking' });
  });

  test('unreadable records keep checking and say so', async () => {
    await publishAs(7);
    recordsUnreadable = true;
    const body = await executionStatusOf();
    recordsUnreadable = false;
    expect(body.verifyCompletion).toMatchObject({ state: 'checking', readable: false });
  });

  test('not live is never paired with a missing settle', async () => {
    let release!: () => void;
    const work = trackPublication(42, () => new Promise<void>((r) => (release = r)));
    // The publication writes its records and ends while the response reads them.
    whileReading = async () => {
      await publishAs(7);
      release();
      await work;
    };
    const first = await executionStatusOf();
    expect(first.verifyCompletion).toMatchObject({ state: 'checking', live: true });
    const next = await executionStatusOf();
    expect(next.verifyCompletion).toMatchObject({ state: 'done', live: false });
  });

  test('overlapping publications stay checking until both end', async () => {
    let release!: () => void;
    const slow = trackPublication(42, () => new Promise<void>((r) => (release = r)));
    await publishAs(7);
    expect((await executionStatusOf()).verifyCompletion?.state).toBe('checking');
    release();
    await slow;
    expect((await executionStatusOf()).verifyCompletion?.state).toBe('done');
  });
});

describe('executeCLIAgent', () => {
  const run = (role: string) =>
    executeCLIAgent(
      42,
      { title: 't', description: null },
      { id: 1, agentType: 'claude-code', name: 'c', modelId: null },
      '',
      '',
      { role, outputFile: 'verify', nextStatus: 'verify_done' } as unknown as Parameters<
        typeof executeCLIAgent
      >[5],
      'ja',
      async () => ({ success: true }) as never,
      async () => ({ id: 1 }),
    );

  test('verifier run holds pending until epilogue ends', async () => {
    const seen: string[] = [];
    epilogueProbe = async () => {
      seen.push((await executionStatusOf()).executionStatus);
    };
    await run('verifier');
    expect(seen).toEqual(['running']);
    expect(hasVerifyStageWork(42)).toBe(false);
  });

  test('verifier epilogue stages carry the session execution', async () => {
    executionId = 31;
    epilogueProbe = async () => {
      await traceVerifyStage(42, 'push', async () => null);
    };
    await run('verifier');
    await flushVerifyStageWrites();
    expect(events.map((e) => JSON.parse(e.payload).executionId)).toEqual([31, 31]);
  });

  test('other roles take no hold, and a throwing epilogue releases it', async () => {
    epilogueProbe = async () => {
      expect(hasVerifyStageWork(42)).toBe(false);
    };
    await run('implementer');
    epilogueProbe = async () => {
      throw new Error('boom');
    };
    await expect(run('verifier')).rejects.toThrow('boom');
    expect(hasVerifyStageWork(42)).toBe(false);
  });
});
