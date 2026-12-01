/**
 * plan-breadth gate tests (task 1679): bounce limit, the auto-approval hold,
 * the reason handed to the next planner, and the failure paths. Real gate,
 * records, hold and planner context; the database is an in-memory double.
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { hasCritiqueInFlight } from '../../phase-critic/critic-inflight';

const repo = mkdtempSync(join(tmpdir(), 'plan-breadth-gate-'));
const notGit = mkdtempSync(join(tmpdir(), 'plan-breadth-nogit-'));
mkdirSync(join(repo, 'pkg', 'big'), { recursive: true });
for (let i = 0; i < 31; i++) writeFileSync(join(repo, 'pkg', 'big', `f${i}.ts`), '');
execFileSync('git', ['init', '-q'], { cwd: repo });
afterAll(() => {
  rmSync(repo, { recursive: true, force: true });
  rmSync(notGit, { recursive: true, force: true });
});

type Row = { id: number; cause: string; toStatus: string; metadata: string; createdAt: Date };
type Where = { cause?: string; toStatus?: string; metadata?: { contains: string } };
let rows: Row[] = [];
let status = 'plan_created';
let plan: string | null = null;
let workDir = repo;
let countFails = false;
let writeFails = false;
let onStatusRead: () => void = () => {};

const add = (d: { cause: string; toStatus?: string; metadata?: string }) => {
  const id = rows.length + 1;
  rows.push({ id, toStatus: 'plan_created', metadata: '{}', ...d, createdAt: new Date(1000 + id) });
};
const match = (w: Where) =>
  rows.filter(
    (r) =>
      (!w.cause || r.cause === w.cause) &&
      (!w.toStatus || r.toStatus === w.toStatus) &&
      (!w.metadata || r.metadata.includes(w.metadata.contains)),
  );
const prisma = {
  $transaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => {
    if (writeFails) throw new Error('write failed');
    return fn(prisma);
  },
  task: {
    findUnique: async () => {
      const seen = { workflowStatus: status };
      onStatusRead();
      return { ...seen, autoApprovePlan: true, parentId: null, workingDirectory: workDir };
    },
    updateMany: async (a: { where: { workflowStatus: string }; data: Record<string, string> }) => {
      if (a.where.workflowStatus !== status) return { count: 0 };
      status = a.data.workflowStatus;
      return { count: 1 };
    },
  },
  userSettings: { findFirst: async () => ({ autoApprovePlan: true }) },
  agentSession: { findFirst: async () => null },
  workflowFile: { findFirst: async () => (plan === null ? null : { content: plan }) },
  workflowTransition: {
    findFirst: async (a: { where: Where; skip?: number }) =>
      [...match(a.where)].reverse()[a.skip ?? 0] ?? null,
    count: async (a: { where: Where }) => {
      if (countFails) throw new Error('count failed');
      return match(a.where).length;
    },
    create: async (a: { data: { cause: string; toStatus: string; metadata: string } }) =>
      add(a.data),
  },
};
const noop = { info() {}, warn() {}, error() {}, debug() {}, fatal() {} };
const logging = { createLogger: () => noop, logger: noop, getBackendLogFilePath: () => '' };
mock.module('../../../../config', () => ({ prisma, ...logging }));
mock.module('../../../../config/logger', () => logging);
mock.module('../../../../config/database', () => ({
  prisma,
  ensureDatabaseConnection: async () => undefined,
}));
mock.module('../../transition-recorder', () => ({
  recordTransition: async (t: { cause: string; toStatus: string; metadata?: unknown }) => {
    // The real recorder swallows write failures.
    if (writeFails) return;
    add({ cause: t.cause, toStatus: t.toStatus, metadata: JSON.stringify(t.metadata ?? {}) });
  },
}));
const archiveWorkflowFile = mock(async () => !(plan = null));
mock.module('../../workflow-file-utils', () => ({
  readWorkflowFile: async () => null,
  archiveWorkflowFile,
}));
const scheduleWorkflowRedispatch = mock(() => {});
mock.module('../../workflow-redispatch', () => ({ scheduleWorkflowRedispatch }));
const none = async () => '';
const passThrough = (_a: number, _b: string, fn: () => unknown) => fn();
// The planner context's other sections are empty doubles.
const stubs: Record<string, Record<string, unknown>> = {
  '../../workflow-stage-timing': { observeWorkflowStage: passThrough },
  '../../workflow-context-snapshot': { snapshotSection: passThrough },
  '../../workflow-memory-context': { buildMemoryContext: none },
  '../../workflow-rejected-plan-context': { buildRejectedPlanContext: none },
  '../../workflow-plan-revision-context': { buildPlanRevisionContext: none },
  '../../plan-decision/operator-decisions': { buildOperatorDecisionSection: none },
  '../../workflow-case-context': { buildCaseContext: none },
  '../../../memory/playbook/playbook-inject': { buildPlaybookContext: none },
  '../../phase-critic': { buildCriticFeedback: none, buildCriticLessonsSection: none },
  '../../subtask-split-policy': { buildSubtaskSplitDirective: () => '' },
  '../../workflow-context-metrics': { recordContextMetrics: none },
  '../../learning/repair-risk-tactic-section': { buildRepairRiskTacticSection: none },
  '../../requirement-replan-context': { buildRequirementReplanContext: none },
  '../../workflow-gate-precision-context': { buildGatePrecisionContext: none },
  '../../workflow-review-replan-context': { buildReviewReplanContext: none },
  '../../task-fit/task-fit-apply': { buildTaskFitAnswerContext: none },
  '../../task-fit/auto-split/task-fit-split-context': { buildTaskFitSplitContext: none },
};
for (const [path, exports] of Object.entries(stubs)) mock.module(path, () => exports);

const { applyPlanBreadthGate } = await import('../plan-breadth-gate');
const { resolvePlanHumanHold } = await import('../../plan-human-hold');
const { buildPlannerContext } = await import('../../workflow-planner-context');

const fence = (body: string) => `\`\`\`json:plan-declaration\n${body}\n\`\`\``;
const planWith = (files: string[], note = '') =>
  `# 実装計画${note}\n\n${fence(JSON.stringify({ version: 1, files }))}\n`;
const BROAD = planWith(['pkg/big/**']);
const NARROW = planWith(['pkg/big/f1.ts']);

/** Save a plan the way every path does: row at plan_created, then the check. */
const save = (content: string) => {
  plan = content;
  status = 'plan_created';
  return applyPlanBreadthGate({ taskId: 1679, content });
};
const causes = () => rows.map((r) => r.cause);
/** Whether the auto-approval hold stops this body (set as the live plan row). */
const held = async (content: string) => {
  plan = content;
  return (await resolvePlanHumanHold(1679))?.broadDeclaration === true;
};

beforeEach(() => {
  rows = [];
  status = 'plan_created';
  plan = null;
  workDir = repo;
  countFails = false;
  writeFails = false;
  onStatusRead = () => {};
  archiveWorkflowFile.mockClear();
  scheduleWorkflowRedispatch.mockClear();
});

describe('bounce limit', () => {
  test('sends back twice, then leaves the plan for a person', async () => {
    expect((await save(BROAD)).bounced).toBe(true);
    expect((await save(planWith(['pkg/**']))).bounced).toBe(true);
    const third = planWith(['pkg/big/*.ts']);
    expect((await save(third)).bounced).toBe(false);
    expect(status).toBe('plan_created');
    expect(causes()).toEqual([
      'plan_breadth_failed',
      'plan_breadth_failed',
      'plan_breadth_exhausted',
    ]);
    expect(scheduleWorkflowRedispatch).toHaveBeenCalledTimes(2);
    expect(await held(third)).toBe(true);
  });

  test('after the limit a passing list is approvable; dropping the declaration is not', async () => {
    await save(BROAD);
    await save(BROAD);
    await save(NARROW);
    expect(causes().at(-1)).toBe('plan_breadth_passed');
    expect(await held(NARROW)).toBe(false);
    expect(await held('# 宣言の無い計画')).toBe(true);
    expect(await held(BROAD)).toBe(true);
  });

  test('one bounce holds the bounced body only', async () => {
    await save(BROAD);
    expect(await held(BROAD)).toBe(true);
    expect(await held(NARROW)).toBe(false);
  });

  test('a task that never bounced records nothing and is not held', async () => {
    expect((await save(NARROW)).bounced).toBe(false);
    expect(rows).toHaveLength(0);
    expect(await resolvePlanHumanHold(1679)).toBeNull();
  });
});

describe('reason for the next planner', () => {
  const build = () =>
    buildPlannerContext(
      1679,
      { title: 't', description: null },
      'ja',
      'standard',
      'TASK_INFO',
      {
        researchHeader: 'R',
        instruction: 'I',
        premortem: 'P',
        selfContainment: 'S',
      } as Parameters<typeof buildPlannerContext>[5],
      'Q',
      'STYLE',
    );

  test('carries the pattern and count until a plan is approved', async () => {
    expect(await build()).not.toContain('pkg/big/**');
    await save(BROAD);
    const context = await build();
    expect(context).toContain('pkg/big/**');
    expect(context).toContain('31 件');
    add({ cause: 'auto_approve_plan', toStatus: 'plan_approved' });
    expect(await build()).not.toContain('pkg/big/**');
  });
});

describe('interleaving and failures', () => {
  test('holds a critique reservation while it works', async () => {
    let during = false;
    onStatusRead = () => {
      during = hasCritiqueInFlight(1679);
    };
    await save(BROAD);
    expect(during).toBe(true);
    expect(hasCritiqueInFlight(1679)).toBe(false);
  });

  test('a status that moved after the check is kept, with no record or archive', async () => {
    onStatusRead = () => {
      status = 'plan_approved';
    };
    expect((await save(BROAD)).bounced).toBe(false);
    expect(status).toBe('plan_approved');
    expect(rows).toHaveLength(0);
    expect(archiveWorkflowFile).not.toHaveBeenCalled();
  });

  test('an already approved task is not judged', async () => {
    status = 'plan_approved';
    expect((await applyPlanBreadthGate({ taskId: 1679, content: BROAD })).bounced).toBe(false);
    expect(rows).toHaveLength(0);
  });

  test('the same save handled twice at once is recorded once', async () => {
    plan = BROAD;
    const input = { taskId: 1679, content: BROAD };
    const out = await Promise.all([applyPlanBreadthGate(input), applyPlanBreadthGate(input)]);
    expect(out.filter((o) => o.bounced)).toHaveLength(1);
    expect(causes()).toEqual(['plan_breadth_failed']);
  });

  test('a plan left behind by a failed archive stays held', async () => {
    archiveWorkflowFile.mockImplementationOnce(async () => false);
    await save(BROAD);
    status = 'plan_created';
    expect(await held(BROAD)).toBe(true);
  });

  test('a directory that is not a repository lets the plan through', async () => {
    workDir = notGit;
    expect((await save(BROAD)).bounced).toBe(false);
    expect(status).toBe('plan_created');
  });

  test('a failed bounce count counts as exhausted and holds the plan', async () => {
    countFails = true;
    expect((await save(BROAD)).bounced).toBe(false);
    expect(causes()).toEqual(['plan_breadth_exhausted']);
    expect(await held(BROAD)).toBe(true);
  });

  test('after the limit, a failed write still leaves the plan held', async () => {
    await save(BROAD);
    await save(BROAD);
    countFails = writeFails = true;
    const next = planWith(['pkg/big/**'], ' v3');
    await save(next);
    expect(await held(next)).toBe(true);
  });

  test('an unreadable history holds the plan', async () => {
    const original = prisma.workflowTransition.findFirst;
    prisma.workflowTransition.findFirst = async () => {
      throw new Error('read failed');
    };
    try {
      expect(await held(NARROW)).toBe(true);
    } finally {
      prisma.workflowTransition.findFirst = original;
    }
  });
});
