/**
 * verify-review-order.fixture
 *
 * Shared setup of verify-review-order.test.ts (split for the file-size limit):
 * an isolated SQLite database per test, the doubles of the jury, the repair
 * loop and commit/PR, and the save-then-review driver. Importing it registers
 * the module mocks and the per-test hooks. Not a test file itself.
 */
import { afterEach, beforeEach, mock } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PrismaClient } from '../../../../generated/prisma-sqlite';
import { replanSnapshotDigest } from '../../../../services/workflow/requirement-replan-evidence';

mock.module('../../../../config/logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
}));

let dir: string;
/** The database of the running test (reassigned per test). */
export const env = {} as { db: PrismaClient };
const prisma = new Proxy({} as PrismaClient, { get: (_t, key) => Reflect.get(env.db, key) });
mock.module('../../../../config', () => ({ prisma }));
mock.module('../../../../config/database', () => ({ prisma }));

type Recorded = {
  taskId: number;
  fromStatus?: string | null;
  toStatus: string;
  actor?: string;
  cause: string;
  phase?: string;
  metadata?: Record<string, unknown>;
};
mock.module('../../../../services/workflow/transition-recorder', () => ({
  recordTransition: async (t: Recorded) => {
    await env.db.workflowTransition.create({
      data: {
        taskId: t.taskId,
        fromStatus: t.fromStatus ?? null,
        toStatus: t.toStatus,
        actor: t.actor ?? 'system',
        cause: t.cause,
        phase: t.phase ?? 'verify',
        metadata: JSON.stringify(t.metadata ?? {}),
      },
    });
  },
}));
mock.module('../../../../services/workflow/workflow-invariants', () => ({
  checkWorkflowInvariants: async () => [],
  normalizeWorkflowStatus: (s: string | null) => s || 'draft',
}));
mock.module('./shared', () => ({
  markLatestExecutionFailed: async () => {},
  wasNonConvergenceCutoffJustRecorded: async () => false,
}));
mock.module('../../../../services/workflow/plan-for-verify', () => ({
  loadPlanContentForVerify: async () => 'PLAN',
}));
mock.module('../../../../services/workflow/verify-claim-loader', () => ({
  loadMeasuredVerification: async () => null,
}));
// NOTE: Every runtime export is stubbed: other modules in the graph import
// validatePlan and the rest, and a mock with validateVerify alone made the file
// fail to load with zero tests run.
const validOutput = () => ({ ok: true, missingSections: [], severity: 0, summary: '' });
mock.module('../../../../services/workflow/phase-output-validator', () => ({
  looksLogPolluted: () => false,
  validateResearch: validOutput,
  validatePlan: validOutput,
  isReusableArtifact: () => false,
  validateVerify: validOutput,
}));
mock.module('../../../../services/workflow/completion-gate', () => ({
  evaluateCompletionGate: async () => ({ allow: true }),
  researchConcludesNoChange: () => false,
}));
mock.module('../../../../services/task/task-resolver', () => ({
  resolvePreferredBaseBranch: async () => null,
}));

export const TASK_ID = 1687;
export const evaluatedAt = new Date('2026-12-01T00:00:00Z');
const snapshot = {
  title: 'task',
  description: '',
  goals: [],
  constraints: [],
  acceptanceCriteria: ['審査中は verify_done にしない'],
  planPolicy: { mode: 'standard' as const, includePlan: true },
  plan: 'PLAN',
  verify: 'verify body',
};
mock.module('../../../../services/workflow/requirement-replan-service', () => ({
  attemptRequirementReplan: async () => ({
    committed: false,
    reason: 'no_mismatch',
    completionReceipt: {
      taskId: TASK_ID,
      executionId: null,
      evaluatedUpdatedAt: evaluatedAt,
      review: {
        snapshotDigest: replanSnapshotDigest(snapshot),
        durationMs: 1,
        tokensUsed: 0,
        modelName: null,
        verdict: { kind: 'no_mismatch', reason: 'matching requirements' },
      },
    },
  }),
}));

// Verifier eligibility: `pending` mode at the gate, `evaluate` after the jury.
type Review = Record<string, unknown> & { verdict: string };
/** What the doubles answer; each test sets what it needs (reset before each test). */
export const state = {
  eligibilityAtGate: 'ok' as 'ok' | 'deferred',
  onReview: (async () => {}) as () => Promise<void>,
  reviewResult: { verdict: 'pass', severity: 0, reasons: [], findings: [] } as Review,
};
mock.module('../../../../services/workflow/verifier-eligibility', () => ({
  holdIfVerifierIneligible: async (p: { reliefMode?: string }) => ({
    outcome: p.reliefMode === 'pending' ? state.eligibilityAtGate : 'ok',
    judgement: { status: 'eligible' },
  }),
  VERIFIER_ELIGIBILITY_DEFERRED_CAUSE: 'verifier_eligibility_deferred',
  VERIFIER_ELIGIBILITY_SETTLED_CAUSE: 'verifier_eligibility_settled',
}));

// The jury lock is pass-through: the order of the state writes is under test.
class JuryGateBusyError extends Error {}
mock.module('../../../../services/workflow/verify-jury-completion', () => ({
  withTaskJuryGate: async (_id: number, fn: () => Promise<unknown>) => fn(),
  JuryGateBusyError,
  recordJuryGateCompletion: async () => {},
}));
mock.module('../../../../services/workflow/jury-review-run', () => ({
  withJuryRun: async (
    _o: unknown,
    fn: (run: { id: number }) => Promise<{ result: unknown }>,
  ): Promise<unknown> => (await fn({ id: 1 })).result,
  confirmJuryRunStillBound: async () => true,
}));
mock.module('../../../../services/workflow/worktree-rebuild-recovery', () => ({
  tryRecoverFromHistoryContamination: async () => ({ recovered: false }),
  notifyRecoveryFallbackBlocked: async () => {},
}));
mock.module('../../../../services/workflow/jury-repair-history', () => ({
  buildJuryRepairReasonForTask: async () => '差分レビュー不合格',
}));
mock.module('../../../../services/workflow/repair-cause', () => ({
  juryBounceGrounds: () => ({}),
}));

mock.module('../../../../services/agents/verification/adversarial-diff-review', () => ({
  reviewDiffAdversarially: async () => {
    await state.onReview();
    return state.reviewResult;
  },
}));

// Same contract as the real (protected) repair: CAS on the status it is given.
export const attemptVerifyRepair = mock(async (taskId: number, fromStatus: string) => {
  const moved = await env.db.task.updateMany({
    where: { id: taskId, workflowStatus: fromStatus },
    data: { workflowStatus: 'plan_approved' },
  });
  if (moved.count !== 1) return { bounced: false, stale: true };
  await env.db.workflowTransition.create({
    data: {
      taskId,
      fromStatus,
      toStatus: 'plan_approved',
      actor: 'system',
      cause: 'verify_repair',
      phase: 'verify',
    },
  });
  return { bounced: true, newStatus: 'plan_approved' };
});
mock.module('../../../../services/workflow/verify-self-repair', () => ({ attemptVerifyRepair }));

export const commitCalls: Array<{ newStatus?: string; verifyGateBlocked: boolean }> = [];
mock.module('./verify-commit-pr', () => ({
  runVerifyCommitPrCompletion: async (p: { newStatus?: string; verifyGateBlocked: boolean }) => {
    commitCalls.push({ newStatus: p.newStatus, verifyGateBlocked: p.verifyGateBlocked });
    return { newStatus: p.newStatus, taskMarkedDone: false, autoCommitPRResult: {} };
  },
}));

const { computeAndApplyStatusTransition } = await import('./status-transition');
const { runVerifyPostSaveAutomation } = await import('./verify-post-save-pipeline');

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'rapitas-verify-review-order-'));
  env.db = new PrismaClient({
    datasources: { db: { url: `file:${join(dir, 'test.db').split('\\').join('/')}` } },
  });
  for (const sql of [
    'CREATE TABLE Task (workspaceId INTEGER, id INTEGER PRIMARY KEY, title TEXT, description TEXT, goals TEXT, constraints TEXT, acceptanceCriteria TEXT, status TEXT, workflowStatus TEXT, updatedAt DATETIME, themeId INTEGER, parentId INTEGER, completedAt DATETIME, githubPrId INTEGER, workflowMode TEXT, haltReason TEXT, haltedAt DATETIME, resumeCondition TEXT, juryRunId INTEGER)',
    'CREATE TABLE WorkflowFile (workspaceId INTEGER, id INTEGER PRIMARY KEY, taskId INTEGER, fileType TEXT, content TEXT, UNIQUE(taskId,fileType))',
    'CREATE TABLE WorkflowModeConfig (workspaceId INTEGER, id INTEGER PRIMARY KEY, mode TEXT, stepDefinitions TEXT)',
    'CREATE TABLE DeveloperModeConfig (workspaceId INTEGER, id INTEGER PRIMARY KEY, taskId INTEGER)',
    'CREATE TABLE AgentSession (workspaceId INTEGER, id INTEGER PRIMARY KEY, configId INTEGER)',
    "CREATE TABLE AgentExecution (workspaceId INTEGER, id INTEGER PRIMARY KEY, command TEXT NOT NULL DEFAULT 'execute', sessionId INTEGER, status TEXT, startedAt DATETIME)",
    'CREATE TABLE ThemeAutoRun (workspaceId INTEGER, id INTEGER PRIMARY KEY, themeId INTEGER UNIQUE, status TEXT)',
    'CREATE TABLE WorkflowTransition (workspaceId INTEGER, id INTEGER PRIMARY KEY AUTOINCREMENT, taskId INTEGER, fromStatus TEXT, toStatus TEXT, actor TEXT, cause TEXT, phase TEXT, executionId INTEGER, sessionId INTEGER, metadata TEXT DEFAULT "{}", invariantViolation BOOLEAN DEFAULT 0, invariantMessage TEXT, createdAt DATETIME DEFAULT CURRENT_TIMESTAMP)',
  ])
    await env.db.$executeRawUnsafe(sql);
  await env.db.$executeRawUnsafe(
    "INSERT INTO Task (id, title, description, goals, constraints, acceptanceCriteria, status, workflowStatus, workflowMode, updatedAt) VALUES (?, ?, ?, '[]', '[]', ?, 'in-progress', 'in_progress', 'standard', ?)",
    TASK_ID,
    snapshot.title,
    snapshot.description,
    JSON.stringify(snapshot.acceptanceCriteria),
    evaluatedAt,
  );
  await env.db.$executeRawUnsafe(
    'INSERT INTO WorkflowFile (id, taskId, fileType, content) VALUES (1, ?, ?, ?), (2, ?, ?, ?)',
    TASK_ID,
    'plan',
    snapshot.plan,
    TASK_ID,
    'verify',
    snapshot.verify,
  );
  state.eligibilityAtGate = 'ok';
  state.onReview = async () => {};
  state.reviewResult = { verdict: 'pass', severity: 0, reasons: [], findings: [] };
  attemptVerifyRepair.mockClear();
  commitCalls.length = 0;
});

afterEach(async () => {
  await env.db.$disconnect();
  await rm(dir, { recursive: true, force: true });
});

/** The task's state columns now. */
export const liveTask = () =>
  env.db.task.findUnique({
    where: { id: TASK_ID },
    select: { workflowStatus: true, haltReason: true, status: true },
  });
/** Recorded transitions of the task matching `where`. */
export const transitions = (where: Record<string, unknown>) =>
  env.db.workflowTransition.findMany({ where: { taskId: TASK_ID, ...where } });

/** Save a passing verify.md and run the post-save automation, as the handler does. */
export async function saveAndReview() {
  const transition = await computeAndApplyStatusTransition({
    taskId: TASK_ID,
    fileType: 'verify',
    currentStatus: 'in_progress',
    savedContent: snapshot.verify,
  });
  return runVerifyPostSaveAutomation({
    completionReceipt: transition.completionReceipt,
    taskId: TASK_ID,
    fileType: 'verify',
    newStatus: transition.newStatus,
    savedContent: snapshot.verify,
  });
}
