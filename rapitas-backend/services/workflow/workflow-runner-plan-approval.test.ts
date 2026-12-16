/**
 * workflow-runner-plan-approval.test
 *
 * The runner's plan_created step against concurrent writers (task 1593). The
 * critic gate, critic lenses, in-flight registry and execution lock are real;
 * only the AI client and the database are doubles.
 */
import { describe, test, expect, mock, beforeEach } from 'bun:test';

let workflowStatus = 'plan_created';
let autoApprove = true;
let taskRowExists = true;
let transitionLog: string[] = []; // oldest first
let transitionReadFails = false;
let growthHook: (() => void) | null = null;
let lastFindFirstArgs: unknown = null;
const created: { cause: string }[] = [];
const updatedAt = new Date(0);
const updateMany = mock(
  async (args: { where: { workflowStatus?: string }; data: { workflowStatus: string } }) => {
    if (args.where.workflowStatus !== workflowStatus) return { count: 0 };
    workflowStatus = args.data.workflowStatus;
    return { count: 1 };
  },
);
const prisma = {
  $transaction: async (
    fn: (tx: Pick<typeof prisma, 'task' | 'workflowTransition'>) => Promise<unknown>,
  ): Promise<unknown> => fn(prisma),
  task: {
    updateMany,
    findUnique: async () =>
      taskRowExists ? { title: 't', description: 'd', acceptanceCriteria: null, updatedAt } : null,
  },
  workflowTransition: {
    count: async () => 0,
    findFirst: async (args?: { where?: { cause?: { in?: string[] } } }) => {
      if (transitionReadFails) throw new Error('db down');
      lastFindFirstArgs = args;
      const wanted = args?.where?.cause?.in ?? [];
      const hit = [...transitionLog].reverse().find((cause) => wanted.includes(cause));
      return hit ? { cause: hit } : null;
    },
    create: async (args: { data: { cause: string } }) => {
      created.push({ cause: args.data.cause });
      return {};
    },
  },
  workflowFile: { findFirst: async () => null },
};
const noop = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };

mock.module('../../config', () => ({ prisma }));
mock.module('../../config/database', () => ({
  prisma,
  ensureDatabaseConnection: () => Promise.resolve(),
}));
mock.module('../../config/logger', () => ({ createLogger: () => noop, logger: noop }));
mock.module('./workflow-runner-item-helpers', () => ({
  shouldAutoApprovePlan: async () => autoApprove,
}));
let lensReply = async () => '{"pass":false,"severity":20,"issues":["軽い指摘"]}';
let lensCalls = 0;
mock.module('../../utils/ai-client', () => ({
  sendAIMessage: async () => {
    // One minor failing lens, two passing: a pass that carries a reason.
    const content =
      lensCalls++ === 0 ? await lensReply() : '{"pass":true,"severity":0,"issues":[]}';
    return { content };
  },
  getDefaultProvider: async () => 'anthropic',
  getDefaultModel: async () => 'critic-model',
  isAnyApiKeyConfigured: async () => true,
}));
mock.module('../../utils/ai-client/aux-ai-mode', () => ({ getAuxAiMode: () => 'api' }));
mock.module('./transition-recorder', () => ({ recordTransition: async () => {} }));
mock.module('./workflow-file-utils', () => ({ archiveWorkflowFile: async () => true }));
mock.module('./workflow-redispatch', () => ({
  REDISPATCH_DELAY_MS: 1000,
  scheduleWorkflowRedispatch: () => {},
}));

type GrowthVerdict =
  | { verdict: 'pass'; content: string | null }
  | { verdict: 'carved'; followUpTaskIds: number[] }
  | { verdict: 'hold'; reason: 'replan_limit' | 'unreadable' }
  | { verdict: 'status_moved' };
let growth: GrowthVerdict = { verdict: 'pass', content: null };
mock.module('./plan-growth/plan-growth-gate', () => ({
  PLAN_GROWTH_HOLD_CAUSE: 'plan_growth_hold',
  MAX_CARVE_OUTS: 2,
  evaluatePlanGrowth: async () => {
    growthHook?.();
    return growth;
  },
}));
const realBaseline = { ...(await import('./plan-growth/plan-baseline')) };
const recordPlanBaseline = mock(async (..._args: unknown[]) => true);
mock.module('./plan-growth/plan-baseline', () => ({ ...realBaseline, recordPlanBaseline }));

const { settlePlanCreated } = await import('./workflow-runner-plan-approval');
const { applyPhaseCriticGate } = await import('./phase-critic/phase-critic-gate');
const { reserveCritique } = await import('./phase-critic/critic-inflight');
const { acquireTaskExecutionLock, releaseTaskExecutionLock } =
  await import('../agents/task-execution-lock');

const updateStatus = mock(async (..._args: unknown[]) => null);
const broadcast = mock((..._args: unknown[]) => {});
const step = (taskId: number) => settlePlanCreated({ updateStatus }, { id: 1, taskId }, broadcast);
const flush = () => new Promise((resolve) => setTimeout(resolve, 20));

beforeEach(() => {
  workflowStatus = 'plan_created';
  autoApprove = true;
  taskRowExists = true;
  transitionLog = [];
  transitionReadFails = false;
  growthHook = null;
  created.length = 0;
  lensCalls = 0;
  growth = { verdict: 'pass', content: null };
  recordPlanBaseline.mockClear();
  updateMany.mockClear();
  updateStatus.mockClear();
  broadcast.mockClear();
});

describe('settlePlanCreated', () => {
  test('does not approve while the critique runs; the late findings bounce the plan', async () => {
    let answer!: () => void;
    const held = new Promise<void>((resolve) => (answer = resolve));
    lensReply = async () => {
      await held;
      return '{"pass":false,"severity":20,"issues":["軽い指摘"]}';
    };
    // NOTE: The plan must still be cut, so its one minor finding comes back as a
    // truncation bounce. 45,000 stopped being cut when 5f73a40fb raised
    // ARTIFACT_MAX_CHARS in phase-critic.input.ts from 40,000 to 100,000.
    const gate = applyPhaseCriticGate({
      taskId: 1,
      phase: 'plan',
      content: 'a'.repeat(105_000),
      currentStatus: 'plan_created',
    });
    let outcome: string | undefined;
    const running = step(1).then((o) => (outcome = o));
    await flush();
    expect(outcome).toBeUndefined();
    expect(updateMany).not.toHaveBeenCalled();

    answer();
    expect((await gate).bounced).toBe(true);
    await running;
    expect(outcome).toBe('continue');
    expect(workflowStatus).toBe('research_done');
    expect(broadcast).not.toHaveBeenCalled();
  });

  test('writes nothing right after waiting, so the loop can re-check stop and ownership', async () => {
    const release = reserveCritique(2);
    const running = step(2);
    await flush();
    release();
    expect(await running).toBe('continue');
    expect(updateMany).not.toHaveBeenCalled();
  });

  test('approves with a compare-and-swap on plan_created', async () => {
    expect(await step(3)).toBe('continue');
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: 3, workflowStatus: 'plan_created', updatedAt },
      data: { workflowStatus: 'plan_approved', status: 'in-progress' },
    });
    expect(broadcast).toHaveBeenCalledWith(1, 3, 'phase_completed', 'plan_created');
  });

  test('waits when the task row is gone, never approving without its version', async () => {
    taskRowExists = false;
    expect(await step(7)).toBe('break');
    expect(updateMany).not.toHaveBeenCalled();
  });

  test('does not overwrite a status that moved after it was read', async () => {
    workflowStatus = 'research_done';
    expect(await step(4)).toBe('continue');
    expect(workflowStatus).toBe('research_done');
    expect(broadcast).not.toHaveBeenCalled();
  });

  test('re-queues while the task execution lock is held', async () => {
    acquireTaskExecutionLock(5);
    try {
      expect(await step(5)).toBe('break');
    } finally {
      releaseTaskExecutionLock(5);
    }
    expect(updateMany).not.toHaveBeenCalled();
    expect(updateStatus).toHaveBeenCalledWith(1, 'queued', { currentPhase: 'plan_created' });
    expect(broadcast).toHaveBeenCalledWith(1, 5, 'execution_requeued', 'plan_created');
  });

  test('waits for manual approval when auto-approval is off', async () => {
    autoApprove = false;
    expect(await step(6)).toBe('break');
    expect(updateStatus).toHaveBeenCalledWith(1, 'waiting_approval', {
      currentPhase: 'plan_created',
    });
    expect(updateMany).not.toHaveBeenCalled();
  });

  test('task 1622: a carved-out plan is not approved and the loop re-reads the status', async () => {
    growth = { verdict: 'carved', followUpTaskIds: [99] };
    expect(await step(8)).toBe('continue');
    expect(updateMany).not.toHaveBeenCalled();
    expect(recordPlanBaseline).not.toHaveBeenCalled();
  });

  test('task 1622: a held plan waits for a person', async () => {
    growth = { verdict: 'hold', reason: 'replan_limit' };
    expect(await step(9)).toBe('break');
    expect(updateMany).not.toHaveBeenCalled();
    expect(updateStatus).toHaveBeenCalledWith(1, 'waiting_approval', {
      currentPhase: 'plan_created',
    });
  });

  test('task 1622: an approval records the judged plan as the baseline', async () => {
    growth = { verdict: 'pass', content: '# plan' };
    expect(await step(10)).toBe('continue');
    expect(updateMany).toHaveBeenCalledTimes(1);
    expect(recordPlanBaseline).toHaveBeenCalledWith(10, '# plan', 'runner');
  });

  describe('task 1952: a plan a person rejected is not auto-approved', () => {
    const expectHeld = async (taskId: number) => {
      expect(await step(taskId)).toBe('break');
      expect(updateMany).not.toHaveBeenCalled();
      expect(workflowStatus).toBe('plan_created');
      expect(created.map((t) => t.cause)).not.toContain('auto_approve_plan');
      expect(updateStatus).toHaveBeenCalledWith(1, 'waiting_approval', {
        currentPhase: 'plan_created',
      });
    };

    test('scene 1: a rejection after the plan save is not approved', async () => {
      transitionLog = ['file_saved:plan', 'manual_plan_rejected'];
      await expectHeld(11);
    });

    test('scene 3: a plan re-saved after the rejection is judged again (file_saved:plan)', async () => {
      transitionLog = ['file_saved:plan', 'manual_plan_rejected', 'file_saved:plan'];
      expect(await step(12)).toBe('continue');
      expect(workflowStatus).toBe('plan_approved');
      expect(created.map((t) => t.cause)).toContain('auto_approve_plan');
    });

    test('scene 3: a plan re-saved after the rejection is judged again (phase_completed:planner)', async () => {
      transitionLog = ['manual_plan_rejected', 'phase_completed:planner'];
      expect(await step(13)).toBe('continue');
      expect(workflowStatus).toBe('plan_approved');
    });

    test('scene 4: no rejection at all approves as before', async () => {
      transitionLog = ['file_saved:plan'];
      expect(await step(14)).toBe('continue');
      expect(workflowStatus).toBe('plan_approved');
    });

    test('scene 5: a manual approval after the rejection passes', async () => {
      transitionLog = ['manual_plan_rejected', 'manual_plan_approved'];
      expect(await step(15)).toBe('continue');
      expect(workflowStatus).toBe('plan_approved');
    });

    test('a rejection recorded while the plan was being judged still stops the approval', async () => {
      // The read before judging sees no rejection; the person rejects while the
      // growth gate runs, so only the read inside the transaction can see it.
      growthHook = () => (transitionLog = ['file_saved:plan', 'manual_plan_rejected']);
      transitionLog = ['file_saved:plan'];
      await step(17);
      expect(workflowStatus).toBe('plan_created');
      expect(created.map((t) => t.cause)).not.toContain('auto_approve_plan');
    });

    test('an empty transition log is not a rejection', async () => {
      expect(await step(18)).toBe('continue');
      expect(workflowStatus).toBe('plan_approved');
    });

    test('the newest record decides: createdAt desc, then id desc for equal times', async () => {
      // The double ignores orderBy, so pin the query that makes equal timestamps safe.
      await step(19);
      expect(lastFindFirstArgs).toMatchObject({
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        where: {
          cause: {
            in: expect.arrayContaining([
              'manual_plan_rejected',
              'manual_plan_approved',
              'file_saved:plan',
              'phase_completed:planner',
            ]),
          },
        },
      });
    });

    test('an unreadable transition log holds instead of approving', async () => {
      transitionReadFails = true;
      await expectHeld(16);
    });
  });
});
