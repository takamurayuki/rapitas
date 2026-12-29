/**
 * task-retry-handler non-convergence tests (task 2290)
 *
 * Drives POST /:id/retry with the rows a repair-loop cutoff leaves behind and reads back the
 * written workflowStatus and verify row, then builds the implementer prompt through
 * workflow-context-builder. The new module is not imported here, so the same file fails on the
 * old handler for the right reason. The DB mocks answer only for the retried task's id.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { Elysia } from 'elysia';

type Row = { cause: string; metadata: string | null };

const TASK_ID = 2282;
const REASON = '受入基準3が未達です。高さの小さい画面でボタンが枠外に出ます';
const FALLBACK = '打ち切りの理由の記録が読めません。直前の verify.md の指摘を確認して直すこと。';

let task: { status: string; workflowStatus: string | null; haltReason?: string };
/** Transition rows, newest first (the order the query asks for). */
let rows: Row[] = [];
let verify: string | null = null;
let entry = 'plan_approved';
let conflict: { baseBranch: string; files: string[] } | null = null;
let failSave = false;
let failRead = false;

type WhereKey = { where: { taskId_fileType: { taskId: number; fileType: string } } };
type FileRow = { taskId: number; fileType: string; content: string };

const isVerifyKey = ({ where }: WhereKey) =>
  where.taskId_fileType.taskId === TASK_ID && where.taskId_fileType.fileType === 'verify';
/** Which side of the upsert stored the row, as Prisma would pick it. */
let written: 'create' | 'update' | null = null;

const taskUpdate = mock((args: { where: { id: number }; data: { workflowStatus?: string } }) => {
  if (args.where.id !== TASK_ID) return Promise.reject(new Error('wrong task updated'));
  if (args.data.workflowStatus) task.workflowStatus = args.data.workflowStatus;
  return Promise.resolve({ id: TASK_ID, status: 'todo' });
});
const findRows = mock(({ where }: { where: { taskId: number } }) => {
  if (failRead) return Promise.reject(new Error('read failed'));
  return Promise.resolve(where.taskId === TASK_ID ? rows : []);
});

const tx = {
  task: { findFirst: async () => null },
  workflowFile: {
    findUnique: async (args: WhereKey) =>
      !isVerifyKey(args) || verify === null
        ? null
        : { content: verify, sha256: 'x', sizeBytes: verify.length },
    upsert: async (args: WhereKey & { create: FileRow; update: { content: string } }) => {
      if (failSave) throw new Error('save failed');
      if (!isVerifyKey(args)) throw new Error('wrong row written');
      written = verify === null ? 'create' : 'update';
      if (written === 'update') verify = args.update.content;
      else if (args.create.taskId === TASK_ID && args.create.fileType === 'verify') {
        verify = args.create.content;
      } else throw new Error('wrong row created');
      return { id: 1 };
    },
  },
  workflowFileVersion: { create: async () => ({}) },
};

mock.module('../../config/database', () => ({
  prisma: {
    task: {
      findUnique: ({ where }: { where: { id: number } }) =>
        Promise.resolve(where.id === TASK_ID ? { ...task } : null),
      update: taskUpdate,
    },
    activityLog: { create: () => Promise.resolve({}) },
    notification: { updateMany: () => Promise.resolve({ count: 0 }) },
    workflowTransition: { findMany: findRows, findFirst: async () => null },
    $transaction: (run: (client: typeof tx) => Promise<unknown>) => run(tx),
  },
  ensureDatabaseConnection: async () => {},
}));
// The router's create / update / delete collaborators are not on the retry path.
mock.module('./task-create-route', () => ({ taskCreateRoute: new Elysia(), HUMAN_SOURCES: [] }));
mock.module('../../services/task/task-deletion', () => ({ deleteTaskWithTrash: async () => ({}) }));
mock.module('../../services/task/task-service', () => ({ updateTask: async () => ({}) }));
mock.module('../../services/task/task-goal-link', () => ({
  resolveTaskGoalLink: async () => ({}),
}));
mock.module('../../services/task/task-filing-origin', () => ({
  recordTaskFiling: async () => {},
}));
// The builder's other roles are not on the implementer path.
mock.module('../../services/workflow/workflow-researcher-context', () => ({
  buildResearcherContext: async () => '',
}));
mock.module('../../services/workflow/workflow-planner-context', () => ({
  buildPlannerContext: async () => '',
}));
mock.module('../../services/workflow/workflow-verifier-context', () => ({
  buildVerifierContext: async () => '',
}));
mock.module('../../services/workflow/verify-self-repair', () => ({
  resolveImplementEntryStatus: () => Promise.resolve(entry),
}));
mock.module('../../services/workflow/conflict-resolution/conflict-reentry', () => ({
  detectConflictReentry: () => Promise.resolve(conflict),
  buildConflictReentrySection: async () => '',
}));
mock.module('../../services/workflow/transition-recorder', () => ({
  recordTransition: () => Promise.resolve(),
}));
mock.module('../../services/workflow/requirement-review-claim', () => ({
  recordRequirementReviewRetryRequest: () => Promise.resolve('created'),
}));
mock.module('../../services/workflow/workflow-file-utils', () => ({
  readWorkflowFile: async (taskId: number, fileType: string) =>
    taskId === TASK_ID && fileType === 'verify' ? verify : null,
}));
mock.module('../../services/workflow/workflow-context-snapshot', () => ({
  invalidateContextSnapshots: async () => 0,
  snapshotSection: async (_t: number, _k: string, build: () => Promise<string>) => build(),
}));
mock.module('../../services/workflow/workflow-stage-timing', () => ({
  observeWorkflowStage: async (_t: number, _s: string, run: () => unknown) => run(),
}));
mock.module('../../services/workflow/workflow-memory-context', () => ({
  buildMemoryContext: async () => '',
}));
mock.module('../../services/workflow/workflow-pitfall-context', () => ({
  buildKnownPitfallsSection: async () => '',
}));
mock.module('../../services/workflow/workflow-hypothesis-context', () => ({
  buildHypothesisContext: async () => '',
}));
mock.module('../../services/workflow/workflow-case-context', () => ({
  buildCaseContext: async () => '',
}));
mock.module('../../services/workflow/workflow-goal-anchor', () => ({
  buildGoalAnchor: async () => '',
}));
mock.module('../../services/workflow/workflow-context-metrics', () => ({
  recordContextMetrics: async () => {},
}));
mock.module('../../services/workflow/learning/repair-risk-tactic-section', () => ({
  buildRepairRiskTacticSection: async () => '',
}));
mock.module('../../services/workflow/phase-critic', () => ({
  buildCriticLessonsSection: async () => '',
}));
mock.module('../../services/workflow/self-check/self-check-record', () => ({
  buildSelfCheckHoldSection: async () => '',
}));
mock.module('../../services/workflow/plan-question-block-record', () => ({
  buildPlanQuestionBlockSection: async () => '',
}));
mock.module('../../services/self-improvement/review-viewpoints', () => ({
  withReviewViewpoints: async (_t: number, constraints: string) => constraints,
}));

const { taskMutationRoutes } = await import('./core/task-mutation-routes');
const { errorHandler } = await import('../../middleware/error-handler');
const { buildRoleContext } = await import('../../services/workflow/workflow-context-builder');

const postRetry = (id: number) =>
  taskMutationRoutes.handle(new Request(`http://localhost/${id}/retry`, { method: 'POST' }));

const row = (cause: string, metadata: unknown): Row => ({
  cause,
  metadata: typeof metadata === 'string' ? metadata : JSON.stringify(metadata),
});

const cutoff = (cause = 'verify_repair_non_convergence', reason: string | undefined = REASON) =>
  row(cause, { reason, taskStatusTo: 'blocked' });
const notice = row('blocked_escalated', { reason: 'verify_no_convergence' });
/** Production order, newest first: the cutoff row follows the one-time notice. */
const history = (cause?: string): Row[] => [cutoff(cause), notice];

async function retryFrom(workflowStatus: string | null) {
  task = { status: 'blocked', workflowStatus };
  taskUpdate.mockClear();
  const response = await postRetry(TASK_ID);
  if (!response.ok) throw new Error(await response.text());
  return task.workflowStatus;
}

const blocks = () => (verify ?? '').split('<!-- repair-feedback:start -->').length - 1;

beforeEach(() => {
  rows = history();
  verify = '# 検証レポート\n\n本文';
  entry = 'plan_approved';
  conflict = null;
  failSave = false;
  failRead = false;
  written = null;
  findRows.mockClear();
});

describe('retryTask after a non-convergence stop', () => {
  test('scene 1: non-convergence stop at in_progress rolls back and records the finding', async () => {
    expect(await retryFrom('in_progress')).toBe('plan_approved');
    expect(verify).toContain(REASON);
    expect(verify).toContain('本文');
  });

  test('scene 1: the implementer prompt carries the last rejection reason', async () => {
    const build = () =>
      buildRoleContext(TASK_ID, 'implementer', { title: 'feature', description: null }, 'ja');
    expect(await build()).not.toContain(REASON);

    await retryFrom('in_progress');

    const prompt = await build();
    expect(prompt).toContain('# 検証 / CI からの差し戻し');
    expect(prompt).toContain(REASON);
  });

  test('a retry of another task id touches nothing', async () => {
    task = { status: 'blocked', workflowStatus: 'in_progress' };
    taskUpdate.mockClear();

    const response = await postRetry(TASK_ID + 1);

    expect(response.status).toBe(404);
    expect(taskUpdate).not.toHaveBeenCalled();
    expect(written).toBeNull();
  });

  test('scene 2: non-convergence stop at verify_done records the finding', async () => {
    expect(await retryFrom('verify_done')).toBe('plan_approved');
    expect(verify).toContain(REASON);
  });

  test('scene 3: lightweight task rolls back to research_done with the finding', async () => {
    entry = 'research_done';
    expect(await retryFrom('in_progress')).toBe('research_done');
    expect(verify).toContain(REASON);
  });

  test('scene 4: a non-convergence-unrelated stop is left as is', async () => {
    rows = [row('hang_backstop', { reason: 'hang', taskStatusTo: 'blocked' })];
    expect(await retryFrom('in_progress')).toBe('in_progress');
    expect(blocks()).toBe(0);
  });

  test('scene 5: conflict re-entry wins over non-convergence', async () => {
    conflict = { baseBranch: 'develop', files: ['shared.ts'] };
    expect(await retryFrom('in_progress')).toBe('plan_approved');
    expect(blocks()).toBe(0);
  });

  test('scene 6: ordinary verify_done block rolls back without a finding', async () => {
    rows = [row('verify_pr_not_created', { taskStatusTo: 'blocked' })];
    expect(await retryFrom('verify_done')).toBe('plan_approved');
    expect(blocks()).toBe(0);
  });

  test('no transitions keeps the current behaviour', async () => {
    rows = [];
    expect(await retryFrom('in_progress')).toBe('in_progress');
    expect(await retryFrom('verify_done')).toBe('plan_approved');
    expect(blocks()).toBe(0);
  });

  test('a missing verify file gets the feedback block only', async () => {
    verify = null;
    await retryFrom('in_progress');
    expect(String(written)).toBe('create');
    expect(String(verify).startsWith('<!-- repair-feedback:start -->')).toBe(true);
    expect(verify).toContain(REASON);
  });

  test('a cutoff row without a reason uses the fallback text', async () => {
    const unreadable = [
      row('verify_repair_non_convergence', { taskStatusTo: 'blocked' }),
      row('verify_repair_non_convergence', { reason: '  ' }),
      row('verify_repair_non_convergence', '{"reason":'),
      { cause: 'verify_repair_non_convergence', metadata: null },
    ];
    for (const cut of unreadable) {
      rows = [cut];
      verify = null;
      expect(await retryFrom('in_progress')).toBe('plan_approved');
      expect(verify).toContain(FALLBACK);
    }
  });

  test('every cutoff cause resumes with the implementer', async () => {
    for (const cause of [
      'verify_repair_non_repairable',
      'verify_repair_non_convergence',
      'verify_repair_lifetime_exceeded',
      'verify_invariant_no_convergence',
    ]) {
      rows = history(cause);
      verify = null;
      expect(await retryFrom('in_progress')).toBe('plan_approved');
      expect(verify).toContain(REASON);
    }
  });

  test('stages before approval are never touched', async () => {
    for (const status of ['draft', 'plan_created', 'awaiting_question', null]) {
      expect(await retryFrom(status)).toBe(status);
    }
    expect(findRows).not.toHaveBeenCalled();
    // research_done with a plan is not ours to advance.
    expect(await retryFrom('research_done')).toBe('research_done');
    expect(blocks()).toBe(0);
    // Already at the entry: only the finding is written.
    expect(await retryFrom('plan_approved')).toBe('plan_approved');
    expect(taskUpdate.mock.calls[0]?.[0].data.workflowStatus).toBeUndefined();
    expect(verify).toContain(REASON);
  });

  test('retrying twice keeps a single feedback block', async () => {
    await retryFrom('in_progress');
    await retryFrom('in_progress');
    expect(blocks()).toBe(1);
  });

  test('rows before the last task_retried are ignored', async () => {
    for (const cause of ['task_retried', 'blocked_auto_retry']) {
      rows = [row(cause, {}), ...history()];
      expect(await retryFrom('in_progress')).toBe('in_progress');
      expect(blocks()).toBe(0);
    }
  });

  test('a newer different stop wins over an older cutoff', async () => {
    rows = [row('hang_backstop', { taskStatusTo: 'blocked' }), ...history()];
    expect(await retryFrom('in_progress')).toBe('in_progress');
    expect(blocks()).toBe(0);
  });

  test('notices newer than the cutoff are skipped', async () => {
    rows = [
      row('blocked_reescalated', { reason: 'verify_no_convergence' }),
      row('note', '{broken'),
      ...history(),
    ];
    expect(await retryFrom('in_progress')).toBe('plan_approved');
    expect(verify).toContain(REASON);
  });

  test('a failed save leaves the task blocked', async () => {
    failSave = true;
    await expect(retryFrom('in_progress')).rejects.toThrow('save failed');
    expect(taskUpdate).not.toHaveBeenCalled();
  });

  test('a failed history read leaves the task blocked', async () => {
    failRead = true;
    await expect(retryFrom('in_progress')).rejects.toThrow('read failed');
    expect(taskUpdate).not.toHaveBeenCalled();
  });
});

describe('POST /:id/retry on a halted task', () => {
  test('a halted task gets 409 from POST /:id/retry and nothing is written', async () => {
    task = {
      status: 'blocked',
      workflowStatus: 'in_progress',
      haltReason: 'ci_repair_stale_reservation',
    };
    taskUpdate.mockClear();
    const app = new Elysia().use(errorHandler).use(taskMutationRoutes);

    const response = await app.handle(
      new Request(`http://localhost/${TASK_ID}/retry`, { method: 'POST' }),
    );
    const body = (await response.json()) as { error: string };

    expect(response.status).toBe(409);
    expect(body.error).toContain('ci_repair_stale_reservation');
    expect(body.error).toContain('release-halt');
    expect(taskUpdate).not.toHaveBeenCalled();
    expect(written).toBeNull();
  });
});
