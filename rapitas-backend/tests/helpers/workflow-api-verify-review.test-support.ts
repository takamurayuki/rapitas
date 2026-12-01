/**
 * workflow-api-verify-review.test-support
 *
 * Shared setup of the API executor's verify.md integration tests (task 1689):
 * a real SQLite database, the real executor and handleSaveFile, and doubles for
 * the model call, the jury, AI reviews, git and GitHub. Importing it registers
 * the module mocks; each test file calls setupVerifyReviewHooks(). Not a test
 * file itself. Kept under tests/ because it imports routes/.
 */
import { afterAll, beforeEach, mock } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { PrismaClient } from '../../generated/prisma-sqlite';
import { SQLITE_INIT_SQL } from '../../src/generated/sqlite-init-sql';

export const dir = mkdtempSync(join(tmpdir(), 'rapitas-api-verify-'));
const dbPath = join(dir, 'test.db');
const init = new Database(dbPath);
init.exec(SQLITE_INIT_SQL);
init.close();
export const db = new PrismaClient({
  datasources: { db: { url: `file:${dbPath.split('\\').join('/')}` } },
  transactionOptions: { maxWait: 15_000, timeout: 20_000 },
});

mock.module('../../config/database', () => ({ prisma: db }));
const config = await import('../../config');
mock.module('../../config', () => ({ ...config, prisma: db }));

/** What the doubles answer; reset before each test. */
export const state = {
  report: 'claude-opus-5-5' as string | null,
  output: '# 検証レポート\n\n全体判定: 成功',
  review: { verdict: 'pass', severity: 0, reasons: [], findings: [] } as Record<string, unknown>,
  onReview: async () => {},
  validation: { ok: true, missingSections: [] as string[], severity: 0, summary: '' },
  onMeasured: () => {},
  repairExhausted: false,
};

const callModel = async (onModel?: (model: string) => void) => {
  if (state.report) onModel?.(state.report);
  return state.output;
};
mock.module('../../services/workflow/workflow-api-callers', () => ({
  callAnthropicAPI: async (
    _k: string,
    _m: string,
    _s: string,
    _u: string,
    onModel?: (model: string) => void,
  ) => callModel(onModel),
  callOpenAIAPI: async () => callModel(),
  decryptApiKey: async (v: string) => v,
}));
mock.module('../../services/local-llm/complexity-assessor', () => ({
  assessComplexity: () => ({ level: 'high', score: 80, reasons: [], canUseLocalLLM: false }),
}));

export const reviewDiff = mock(async (_input: { taskId: number; worktreePath?: string | null }) => {
  await state.onReview();
  return state.review;
});
const realJury = await import('../../services/agents/verification/adversarial-diff-review');
mock.module('../../services/agents/verification/adversarial-diff-review', () => ({
  ...realJury,
  reviewDiffAdversarially: reviewDiff,
}));

const { replanSnapshotDigest } =
  await import('../../services/workflow/requirement-replan-evidence');
const realReplanReview = await import('../../services/workflow/requirement-replan-review');
mock.module('../../services/workflow/requirement-replan-review', () => ({
  ...realReplanReview,
  reviewRequirementReplan: async (snapshot: Parameters<typeof replanSnapshotDigest>[0]) => ({
    verdict: { kind: 'no_mismatch', reason: 'matching requirements' },
    snapshotDigest: replanSnapshotDigest(snapshot),
    durationMs: 1,
    tokensUsed: 0,
    modelName: null,
  }),
}));
const realValidator = await import('../../services/workflow/phase-output-validator');
mock.module('../../services/workflow/phase-output-validator', () => ({
  ...realValidator,
  validateVerify: () => state.validation,
}));
const realClaims = await import('../../services/workflow/verify-claim-loader');
mock.module('../../services/workflow/verify-claim-loader', () => ({
  ...realClaims,
  loadMeasuredVerification: async () => {
    state.onMeasured();
    return undefined;
  },
}));
const realGate = await import('../../services/workflow/completion-gate');
mock.module('../../services/workflow/completion-gate', () => ({
  ...realGate,
  evaluateCompletionGate: async () => ({ allow: true }),
}));
mock.module('../../services/workflow/verify-round', () => ({
  recordVerifyRoundInBackground: () => {},
}));

// Same contract as the real (protected) repair: CAS on the status it is given.
export const attemptVerifyRepair = mock(async (taskId: number, fromStatus: string | null) => {
  if (state.repairExhausted) return { bounced: false };
  const moved = await db.task.updateMany({
    where: { id: taskId, workflowStatus: fromStatus },
    data: { workflowStatus: 'plan_approved' },
  });
  if (moved.count !== 1) return { bounced: false, stale: true };
  await db.workflowTransition.create({
    data: {
      taskId,
      fromStatus,
      toStatus: 'plan_approved',
      actor: 'system',
      cause: 'verify_repair',
      phase: 'verify',
    },
  });
  return { bounced: true, newStatus: 'plan_approved', attempt: 1 };
});
const realRepair = await import('../../services/workflow/verify-self-repair');
mock.module('../../services/workflow/verify-self-repair', () => ({
  ...realRepair,
  attemptVerifyRepair,
}));

export const commit = mock(async (p: { newStatus?: string; verifyGateBlocked: boolean }) => ({
  newStatus: p.newStatus,
  taskMarkedDone: false,
  autoCommitPRResult: {},
}));
mock.module('../../routes/workflow/handlers/file-save/verify-commit-pr', () => ({
  runVerifyCommitPrCompletion: commit,
}));

// The route module the server mounts: loading it must register the save the
// executor uses (verify-save-port) — the test registers nothing itself.
await import('../../routes/workflow/core/workflow');
const { executeAPIAgent } = await import('../../services/workflow/workflow-api-executor');
export const { runFallbackJuryGate } =
  await import('../../services/workflow/verify-fallback-jury-gate');
const verifyReviewPending = await import('../../services/workflow/verify-review-pending');
export const { reserveVerifyReview } = verifyReviewPending;
const { resetVerifyReviewReservations } = verifyReviewPending;

/** A task waiting for its verifier, with the implementer's worktree session. */
export async function seed(options: { worktree?: boolean } = {}) {
  const { id: themeId } = await db.theme.create({ data: { name: '検証の経路' } });
  const { id: taskId } = await db.task.create({
    data: {
      title: 'API の検証',
      themeId,
      status: 'in-progress',
      workflowStatus: 'in_progress',
      workflowMode: 'standard',
      acceptanceCriteria: JSON.stringify(['審査に合格するまで verify_done にしない']),
      goals: '[]',
      constraints: '[]',
    },
  });
  await db.workflowFile.create({
    data: { taskId, fileType: 'plan', content: 'PLAN', sha256: 'x', sizeBytes: 4 },
  });
  const agent = await db.aIAgentConfig.create({
    data: { agentType: 'anthropic-api', name: 'api verifier' },
  });
  const devConfig = await db.developerModeConfig.create({ data: { taskId } });
  if (options.worktree !== false) {
    await db.agentSession.create({
      data: {
        configId: devConfig.id,
        mode: 'workflow-implementer',
        status: 'completed',
        worktreePath: dir,
        branchName: 'feature/t1-api',
        createdAt: new Date(Date.now() - 60_000),
      },
    });
  }
  return { taskId, agentConfigId: agent.id, devConfigId: devConfig.id };
}

type Seeded = Awaited<ReturnType<typeof seed>>;

export const verify = (s: Seeded, assertOwnership?: () => void) =>
  executeAPIAgent(
    s.taskId,
    { title: 'API の検証', description: null },
    {
      id: s.agentConfigId,
      agentType: 'anthropic-api',
      name: 'api verifier',
      modelId: 'claude-opus-5-5',
      apiKeyEncrypted: null,
      endpoint: null,
    },
    'system',
    'context',
    { role: 'verifier', outputFile: 'verify', nextStatus: 'verify_done' },
    'ja',
    async () => ({ success: true, role: 'verifier', status: 'verify_done' }),
    async () => ({ id: s.devConfigId }),
    assertOwnership,
  );

export const task = (taskId: number) => db.task.findUniqueOrThrow({ where: { id: taskId } });
export const enteredVerifyDone = (taskId: number) =>
  db.workflowTransition.count({ where: { taskId, toStatus: 'verify_done' } });
export const verifierRun = (taskId: number) =>
  db.agentExecution.findFirstOrThrow({
    where: { session: { mode: 'workflow-verifier', config: { taskId } } },
    include: { session: true },
  });

/** Register the per-test reset and the database cleanup in the calling file. */
export function setupVerifyReviewHooks(): void {
  afterAll(async () => {
    await db.$disconnect();
    const actual = realpathSync(dir);
    if (actual.toLowerCase().startsWith(realpathSync(tmpdir()).toLowerCase() + sep)) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // Windows may still hold the database file; the OS temp cleanup removes it.
      }
    }
  });

  beforeEach(() => {
    state.report = 'claude-opus-5-5';
    state.output = '# 検証レポート\n\n全体判定: 成功';
    state.review = { verdict: 'pass', severity: 0, reasons: [], findings: [] };
    state.onReview = async () => {};
    state.validation = { ok: true, missingSections: [], severity: 0, summary: '' };
    state.onMeasured = () => {};
    state.repairExhausted = false;
    reviewDiff.mockClear();
    attemptVerifyRepair.mockClear();
    commit.mockClear();
    resetVerifyReviewReservations();
  });
}
