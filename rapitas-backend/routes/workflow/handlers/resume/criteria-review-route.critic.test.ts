/**
 * criteria-review-route.critic.test
 *
 * The critic held back for a criteria rewrite runs once the person's answer
 * settled the criteria (task 2308). Drives the answer entry
 * applyQuestionAnswerByKind with the real critic gate; only the judges, the
 * database and the steps around it are stubbed.
 */
import { describe, it, expect, mock, beforeEach } from 'bun:test';

type Row = Record<string, unknown>;
const noopLogger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
const TASK_ID = 2308;
let task: { workflowStatus: string; workflowMode: string; updatedAt: Date };
let transitions: Row[] = [];
let events: string[] = [];
let priorBounces = 0;
let verdict: 'pass' | 'fail' | 'throw' = 'fail';
let question = '# 質問';

const transition = {
  findFirst: async (a: { where: { toStatus?: string; cause?: string } }) =>
    [...transitions]
      .reverse()
      .find(
        (r) =>
          (!a.where.toStatus || r.toStatus === a.where.toStatus) &&
          (!a.where.cause || r.cause === a.where.cause),
      ) ?? null,
  create: async (a: { data: Row }) => void transitions.push({ id: 100, ...a.data }),
  count: async () => priorBounces,
};
const taskTable = {
  findUnique: async () => ({ ...task, id: TASK_ID, title: 't', acceptanceCriteria: '["c"]' }),
  update: async (a: { data: Row }) => Object.assign(task, a.data),
  updateMany: async (a: { where: { workflowStatus?: string; status?: string }; data: Row }) => {
    if (a.where.status) return { count: 0 };
    if (a.where.workflowStatus && a.where.workflowStatus !== task.workflowStatus) {
      return { count: 0 };
    }
    Object.assign(task, a.data);
    return { count: 1 };
  },
};
const prismaStub = {
  task: taskTable,
  workflowTransition: transition,
  $transaction: async (fn: (tx: unknown) => Promise<unknown>) =>
    fn({ task: taskTable, workflowTransition: transition }),
};
mock.module('../../../../config', () => ({ prisma: prismaStub, createLogger: () => noopLogger }));
mock.module('../../../../config/database', () => ({ prisma: prismaStub }));
mock.module('../../../../config/logger', () => ({
  createLogger: () => noopLogger,
  logger: noopLogger,
  getBackendLogFilePath: () => 'b.log',
}));
mock.module('../../../../services/workflow/workflow-file-utils', () => ({
  readWorkflowFile: async (_id: number, type: string) =>
    type === 'research' ? '# 調査' : question,
  writeWorkflowFile: async (_id: number, _type: string, body: string) => {
    question = body;
  },
  archiveWorkflowFile: async () => undefined,
}));
mock.module('../../../../services/workflow/transition-recorder', () => ({
  recordTransition: async (input: Row) =>
    void transitions.push({ ...input, metadata: JSON.stringify(input.metadata ?? {}) }),
}));
mock.module('../../../../services/workflow/publication-cancellation-guard', () => ({
  isLatestExecutionCancelled: async () => false,
}));
mock.module('../../../../services/workflow/workflow-redispatch', () => ({
  scheduleWorkflowRedispatch: () => void events.push('redispatch'),
}));
const critiquePhase = mock(async () => {
  events.push('critic');
  if (verdict === 'throw') throw new Error('critic down');
  return { verdict, severity: 70, reasons: ['thin'] };
});
const realCritic = await import('../../../../services/workflow/phase-critic/phase-critic');
mock.module('../../../../services/workflow/phase-critic/phase-critic', () => ({
  ...realCritic,
  critiquePhase,
  isPhaseCriticEnabled: () => true,
}));
mock.module('../../../../services/workflow/phase-critic/phase-critic-gate.context', () => ({
  gatherCriticContext: async () => undefined,
  buildCriticFeedback: async () => '',
  buildCriticExhaustedFeedback: async () => '',
}));
mock.module('../../../../services/workflow/research-criteria-review', () => ({
  applyCriteriaReviewSelection: async () => {
    events.push('rewrite');
    return true;
  },
}));
mock.module('../../../../services/workflow/task-fit/file-split/research-file-fit-answer', () => ({
  applyPendingResearchFileFit: async () => {
    events.push('file_check');
    return false;
  },
}));
mock.module('../../../../services/workflow/screen-mock/screen-mock-settle', () => ({
  raiseScreenMockAfterAnswer: async () => false,
  settleScreenMockFromResearch: async () => false,
}));
const resume = mock(async () => {
  events.push('resume');
  task.workflowStatus = 'research_done';
  return { taskId: TASK_ID, toStatus: 'research_done' as const };
});
mock.module('../workflow-handlers-resume-continuation', () => ({
  applyResumeFromQuestionAnswerLocked: resume,
}));
mock.module('../workflow-handlers-resume', () => ({
  applyIntakeQuestionAnswerLocked: async () => undefined,
}));

const { applyQuestionAnswerByKind } = await import('../workflow-handlers-resume-dispatch');
const { hasCritiqueInFlight } =
  await import('../../../../services/workflow/phase-critic/critic-inflight');

const answer = (key = 'adopt', actor: 'user' | 'system' = 'user') =>
  applyQuestionAnswerByKind({
    taskId: TASK_ID,
    answer: '回答本文',
    actor,
    sourceLabel: 'ユーザー選択',
    selections: [{ questionId: 'criteria', selectedKey: key }],
  });
const causes = () => transitions.map((t) => t.cause);
const resolved = () => transitions.filter((t) => t.cause === 'question_resolved');
const pause = (metadata: Row) => ({
  id: 1,
  taskId: TASK_ID,
  toStatus: 'awaiting_question',
  fromStatus: 'research_done',
  cause: 'criteria_review_question',
  metadata: JSON.stringify({
    previousStatus: 'research_done',
    kind: 'execution_continuation',
    ...metadata,
  }),
});

beforeEach(() => {
  task = { workflowStatus: 'awaiting_question', workflowMode: 'standard', updatedAt: new Date() };
  transitions = [pause({ criticPending: true })];
  events = [];
  priorBounces = 0;
  verdict = 'fail';
  question = '# 質問';
  critiquePhase.mockClear();
  resume.mockClear();
});

describe('answering a criteria question whose critic was held back', () => {
  it('returns draft when the answered research is rejected', async () => {
    const result = await answer();
    expect(result.toStatus).toBe('draft');
    expect(task.workflowStatus).toBe('draft');
    expect(resume).not.toHaveBeenCalled();
    expect(events.filter((e) => e === 'redispatch')).toHaveLength(1);
    expect(events).not.toContain('file_check');
    expect(resolved()).toHaveLength(1);
    expect(resolved()[0]).toMatchObject({ toStatus: 'draft', actor: 'user' });
    expect(JSON.parse(resolved()[0].metadata as string)).toMatchObject({
      followedBy: 'research_critic',
      answer: '回答本文',
      operatorAnswer: { answer: '回答本文', questionExcerpt: '# 質問' },
    });
    expect(question).toContain('## 回答\n回答本文');
    expect(hasCritiqueInFlight(TASK_ID)).toBe(false);
  });

  it('records an automatic answer without an operator answer', async () => {
    expect((await answer('adopt', 'system')).toStatus).toBe('draft');
    expect(JSON.parse(resolved()[0].metadata as string)).not.toHaveProperty('operatorAnswer');
  });

  it('critiques after the rewrite and before the file check', async () => {
    verdict = 'pass';
    const result = await answer();
    expect(events).toEqual(['rewrite', 'critic', 'file_check', 'resume']);
    expect(result.toStatus).toBe('research_done');
  });

  it('critiques when the person keeps the current criteria', async () => {
    verdict = 'pass';
    await answer('keep');
    expect(critiquePhase).toHaveBeenCalledTimes(1);
  });

  it('resumes when the budget is spent', async () => {
    priorBounces = 1;
    const result = await answer();
    expect(result.toStatus).toBe('research_done');
    expect(causes()).toContain('research_critic_exhausted');
    // The exhausted row must not read as a newer pause.
    const exhausted = transitions.find((t) => t.cause === 'research_critic_exhausted');
    expect(exhausted?.toStatus).toBe('research_done');
    expect(resume).toHaveBeenCalledTimes(1);
  });

  it('restores the pause when the critic throws', async () => {
    verdict = 'throw';
    let statusAtResume = '';
    resume.mockImplementationOnce(async () => {
      statusAtResume = task.workflowStatus;
      return { taskId: TASK_ID, toStatus: 'research_done' as const };
    });
    expect((await answer()).toStatus).toBe('research_done');
    expect(statusAtResume).toBe('awaiting_question');
    expect(hasCritiqueInFlight(TASK_ID)).toBe(false);
  });

  it('critiques once for a repeated answer', async () => {
    await answer();
    await expect(answer()).rejects.toThrow('既に回答済み');
    expect(critiquePhase).toHaveBeenCalledTimes(1);
  });

  it('does not critique a question that held nothing back', async () => {
    transitions = [pause({})];
    await answer();
    expect(critiquePhase).not.toHaveBeenCalled();
  });
});
