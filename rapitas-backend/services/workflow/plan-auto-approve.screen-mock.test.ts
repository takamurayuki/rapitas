/**
 * plan-auto-approve.screen-mock.test
 *
 * The production entry of the check after the plan (#2056): maybeAutoApprovePlan runs it
 * before the auto-approve settings, with the real backstop module.
 */
import { describe, it, expect, mock, beforeEach } from 'bun:test';

let status = 'plan_created';
let autoApprove = false;
let research = '';
let planReadFails = false;
let askFails = false;
const approvals: string[] = [];
const logger = { info() {}, warn() {}, error() {}, debug() {} };
const updateMany = async (a: {
  where: { workflowStatus?: string };
  data: { workflowStatus: string };
}) => {
  if (a.where.workflowStatus && a.where.workflowStatus !== status) return { count: 0 };
  status = a.data.workflowStatus;
  if (status === 'plan_approved') approvals.push(status);
  return { count: 1 };
};
const PLAN =
  '```json:plan-declaration\n' +
  '{"version":1,"files":["src/pages/A.tsx"],"commands":[],"externalHosts":[]}\n```\n';
const prisma = {
  $transaction: async (fn: (tx: unknown) => Promise<unknown>) =>
    fn({ task: { updateMany }, workflowTransition: { create: async () => ({}) } }),
  userSettings: { findFirst: async () => ({ autoApprovePlan: autoApprove }) },
  task: {
    findUnique: async () => ({
      id: 2056,
      title: 't',
      workflowStatus: status,
      parentId: null,
      autoApprovePlan: false,
      status: 'in-progress',
    }),
    updateMany,
  },
  workflowFile: {
    findFirst: async () => {
      if (planReadFails) throw new Error('read failed');
      return { content: PLAN };
    },
  },
  workflowTransition: { findFirst: async () => null, create: async () => ({}) },
  activityLog: { create: async () => ({}) },
};
mock.module('../../config', () => ({ prisma, createLogger: () => logger }));
mock.module('../../config/database', () => ({ prisma }));
mock.module('../../config/logger', () => ({ createLogger: () => logger, logger }));
mock.module('./workflow-file-utils', () => ({
  readWorkflowFile: async () => research,
  writeWorkflowFile: async () => '',
  archiveWorkflowFile: async () => true,
}));
const askScreenMock = mock(async () => {
  if (askFails) throw new Error('ask failed');
  status = 'awaiting_question';
  return true;
});
mock.module('./screen-mock/screen-mock-settle', () => ({ askScreenMock }));
mock.module('./plan-human-hold', () => ({
  resolvePlanHumanHold: async () => null,
  recordPlanHumanHold: async () => {},
}));
mock.module('./plan-auto-approve.policy', () => ({
  isManualPlanApprovalHeld: async () => false,
  isPlanRejectedSinceLastSave: async () => false,
  resolveEffectiveAutoApprovePlan: async () => true,
}));
mock.module('./plan-decision', () => ({
  evaluatePlanDecisions: async () => ({ status: 'pass' }),
  raiseDecisionQuestion: async () => false,
}));
mock.module('./plan-growth/plan-growth-gate', () => ({
  evaluatePlanGrowth: async () => ({ verdict: 'pass', content: null }),
}));
mock.module('./transition-recorder', () => ({ recordTransition: async () => {} }));
mock.module('./plan-approval-queue-sync', () => ({
  syncAfterPlanApprovalAndNotifyTheme: async () => ({}),
}));
mock.module('../memory/decision-journal', () => ({ recordPlanDecision: async () => {} }));

const { maybeAutoApprovePlan } = await import('./plan-auto-approve');
const approve = () => maybeAutoApprovePlan(2056, 'ja', { autoAdvance: false });

beforeEach(() => {
  status = 'plan_created';
  autoApprove = false;
  research = '';
  planReadFails = false;
  askFails = false;
  approvals.length = 0;
  askScreenMock.mockClear();
});

describe('maybeAutoApprovePlan — screen-mock backstop', () => {
  it('maybeAutoApprovePlan stops a screen plan with auto-approve off', async () => {
    const result = await approve();
    expect(result).toEqual({ newStatus: 'awaiting_question', autoApproved: false });
    expect(askScreenMock).toHaveBeenCalledTimes(1);
  });

  it('does not approve a screen plan with auto-approve on', async () => {
    autoApprove = true;
    expect((await approve()).newStatus).toBe('awaiting_question');
    expect(approvals).toHaveLength(0);
  });

  it('approves a declared internal fix as before', async () => {
    autoApprove = true;
    research =
      '```json task-fit\n{"plannedFiles":["src/pages/A.tsx"],' +
      '"screenInternalFix":{"declared":true,"reason":"型だけ"}}\n```';
    expect((await approve()).newStatus).toBe('plan_approved');
    expect(askScreenMock).not.toHaveBeenCalled();
  });

  it('reports research_done when asking fails', async () => {
    autoApprove = true;
    askFails = true;
    expect(await approve()).toEqual({ newStatus: 'research_done', autoApproved: false });
    expect(approvals).toHaveLength(0);
  });

  it('unreadable plan is not approved', async () => {
    autoApprove = true;
    planReadFails = true;
    expect(await approve()).toEqual({ newStatus: 'plan_created', autoApproved: false });
    expect(approvals).toHaveLength(0);
  });
});
