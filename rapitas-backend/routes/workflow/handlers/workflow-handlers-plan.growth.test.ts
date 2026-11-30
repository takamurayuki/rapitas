/**
 * workflow-handlers-plan.growth.test
 *
 * handleApprovePlan and the growth gate (task 1622, d7): an operator approval of
 * a grown plan is carved out without approving, a held one is refused, a UI
 * approval goes through (also when the check fails) and records the baseline.
 * Kept apart from workflow-handlers-plan.test.ts, which is over the line limit.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';

const update = mock(async (args: { data: { workflowStatus: string } }) => ({
  id: 1,
  title: 't',
  themeId: null,
  workflowStatus: args.data.workflowStatus,
}));
const prisma = {
  task: {
    findUnique: async () => ({ id: 1, status: 'in-progress', workflowStatus: 'plan_created' }),
    update,
    count: async () => 0,
  },
  activityLog: { create: async () => ({}) },
};
mock.module('../../../config', () => ({ prisma }));
mock.module('../../../config/database', () => ({
  prisma,
  ensureDatabaseConnection: () => Promise.resolve(),
}));
const noop = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
mock.module('../../../config/logger', () => ({ createLogger: () => noop, logger: noop }));
const transitions: { cause: string }[] = [];
mock.module('../../../services/workflow/transition-recorder', () => ({
  recordTransition: async (t: { cause: string }) => {
    transitions.push(t);
  },
}));
mock.module('../../../services/workflow/workflow-file-utils', () => ({
  readWorkflowFile: async () => '# plan read by the handler',
}));
mock.module('../../../services/memory/decision-journal', () => ({
  recordPlanDecision: async () => {},
}));
mock.module('../../../services/workflow/plan-approval-queue-sync', () => ({
  syncAfterPlanApprovalAndNotifyTheme: async () => ({ released: 0 }),
}));
mock.module('../../../services/workflow/ai-orchestra', () => ({
  AIOrchestra: {
    getInstance: () => ({
      enqueueSubtasksForExecution: async () => {},
      handlePlanApproved: async () => {},
    }),
  },
}));
mock.module('../../../services/workflow/workflow-orchestrator', () => ({
  WorkflowOrchestrator: {
    getInstance: () => ({ advanceWorkflow: async () => ({ success: true }) }),
  },
}));
mock.module('../deviation/deviation-handlers', () => ({
  recordApprovalDeviationAudit: async () => ({ saved: true }),
}));
mock.module('../../../services/system/prompt-language-store', () => ({
  readPromptLanguage: () => 'ja',
}));

type Verdict = Record<string, unknown>;
let growth: () => Promise<Verdict> = async () => ({ verdict: 'pass', content: '# judged' });
const gateCalls: { approver: string }[] = [];
mock.module('../../../services/workflow/plan-growth/plan-growth-gate', () => ({
  PLAN_GROWTH_HOLD_CAUSE: 'plan_growth_hold',
  MAX_CARVE_OUTS: 2,
  evaluatePlanGrowth: async (_id: number, opts: { approver: string }) => {
    gateCalls.push(opts);
    return growth();
  },
}));
const recordPlanBaseline = mock(async (..._args: unknown[]) => true);
mock.module('../../../services/workflow/plan-growth/plan-baseline', () => ({ recordPlanBaseline }));

const { handleApprovePlan } = await import('./workflow-handlers-plan');

const approve = (source: string) =>
  handleApprovePlan({
    params: { taskId: '1' },
    body: { approved: true },
    headers: { 'x-rapitas-source': source },
    set: { status: 200 },
  });

beforeEach(() => {
  update.mockClear();
  recordPlanBaseline.mockClear();
  transitions.length = 0;
  gateCalls.length = 0;
  growth = async () => ({ verdict: 'pass', content: '# judged' });
});

describe('handleApprovePlan and the growth gate', () => {
  test('an operator approval of a grown plan is carved out and not approved', async () => {
    growth = async () => ({ verdict: 'carved', followUpTaskIds: [42] });
    const res = await approve('operator');
    expect(res).toMatchObject({
      approved: false,
      carvedOut: { followUpTaskIds: [42] },
      workflowStatus: 'research_done',
    });
    expect(gateCalls).toEqual([{ approver: 'operator', redispatch: true, language: 'ja' }]);
    expect(update).not.toHaveBeenCalled();
    expect(transitions).toEqual([]);
  });

  test('a held plan is refused for the operator', async () => {
    growth = async () => ({ verdict: 'hold', reason: 'replan_limit' });
    await expect(approve('operator')).rejects.toThrow('replan_limit');
    expect(update).not.toHaveBeenCalled();
  });

  test('a UI approval is approved and records the judged plan as the baseline', async () => {
    const res = await approve('ui');
    expect(res).toMatchObject({ workflowStatus: 'plan_approved' });
    expect(gateCalls[0].approver).toBe('ui');
    expect(recordPlanBaseline).toHaveBeenCalledWith(1, '# judged', 'ui');
  });

  test('a UI approval goes through when the check throws, recording the current plan', async () => {
    growth = async () => {
      throw new Error('gate down');
    };
    const res = await approve('ui');
    expect(res).toMatchObject({ workflowStatus: 'plan_approved' });
    expect(recordPlanBaseline).toHaveBeenCalledWith(1, '# plan read by the handler', 'ui');
  });

  test('an operator approval is held when the check throws', async () => {
    growth = async () => {
      throw new Error('gate down');
    };
    await expect(approve('operator')).rejects.toThrow('unreadable');
    expect(update).not.toHaveBeenCalled();
  });

  test('a rejection never runs the check', async () => {
    await handleApprovePlan({
      params: { taskId: '1' },
      body: { approved: false },
      headers: { 'x-rapitas-source': 'ui' },
      set: { status: 200 },
    });
    expect(gateCalls).toEqual([]);
    expect(recordPlanBaseline).not.toHaveBeenCalled();
  });
});
