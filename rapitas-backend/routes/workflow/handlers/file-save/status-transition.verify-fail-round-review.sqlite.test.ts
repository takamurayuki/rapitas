/**
 * status-transition.verify-fail-round-review.sqlite.test
 *
 * Task 1955 on a real SQLite database: runVerifySaveGate runs the REAL attemptVerifyRepair and the
 * REAL jury run; only the review model and the gate's read-only inputs are stubbed. Pins what is
 * actually stored — the single `verify_repair` row and its reason, and the JuryReviewRun source.
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import {
  raw,
  setAfterOperation,
  disposeDatabase,
} from '../../../../services/workflow/task-iteration-budget.sqlite.test-support';

const resumed: unknown[] = [];
mock.module('../../../../services/workflow/verify-self-repair-resume', () => ({
  resolveRepairCaller: () => 'http_save',
  ensureRunnerResumes: async (_id: number, receipt: unknown) => {
    resumed.push(receipt);
  },
}));
// NOTE: Real modules are loaded first (top-level await) because bun does not await an async factory.
const stub = async (path: string, over: Record<string, unknown>) => {
  const real = { ...(await import(path)) };
  mock.module(path, () => ({ ...real, ...over }));
};
const svc = '../../../../services/workflow';
await stub(`${svc}/requirement-replan-service`, {
  attemptRequirementReplan: async () => ({ committed: false, reason: 'no_mismatch' }),
});
let verifierOk = false;
await stub(`${svc}/phase-output-validator`, {
  validateVerify: () =>
    verifierOk
      ? { ok: true, severity: 0, summary: '', missingSections: [] }
      : { ok: false, severity: 90, summary: 'gate: criterion 2 not met' },
});
await stub(`${svc}/plan-for-verify`, { loadPlanContentForVerify: async () => 'plan' });
await stub(`${svc}/verify-claim-loader`, { loadMeasuredVerification: async () => ({ job: null }) });
await stub(`${svc}/verify-draft/verify-draft-gate`, {
  observeDraftShadow: async () => null,
  applyDraftRejections: async (v: unknown) => v,
});
await stub(`${svc}/zero-diff-pr-verify-claim`, {
  allowZeroDiffTestsNotRun: async (
    _t: unknown,
    _c: unknown,
    _p: unknown,
    _m: unknown,
    v: unknown,
  ) => v,
});
await stub(`${svc}/worktree-rebuild-recovery`, {
  tryRecoverFromHistoryContamination: async () => ({ recovered: false }),
});
let review: () => Promise<unknown> = async () => null;
let reviewCalls = 0;
mock.module('../../../../services/agents/verification/adversarial-diff-review', () => ({
  reviewDiffAdversarially: async () => {
    reviewCalls++;
    return review();
  },
}));
const { runVerifySaveGate } = await import('./status-transition-verify-gate');
const { runAdversarialDiffReview } = await import('./verify-adversarial-review');

const HEADING = '【差分レビューの指摘（同じ周回）】';
const BLOCKER = {
  severity: 'blocker',
  summary: 'BLOCKER_SUMMARY',
  evidence: 'a.ts:1',
  gating: true,
};
let taskId = 0;

beforeEach(async () => {
  resumed.length = 0;
  setAfterOperation(null);
  verifierOk = false;
  reviewCalls = 0;
  review = async () => ({ verdict: 'fail', findings: [BLOCKER], diffFingerprint: 'fp-1' });
  for (const m of [
    'juryReviewRun',
    'workflowTransition',
    'workflowFileVersion',
    'workflowFile',
    'agentExecution',
    'agentSession',
    'developerModeConfig',
    'activityLog',
    'task',
  ] as const)
    await (raw[m] as unknown as { deleteMany(): Promise<unknown> }).deleteMany();
  taskId = (
    await raw.task.create({
      data: { title: 'fail-round', status: 'in-progress', workflowStatus: 'in_progress' },
    })
  ).id;
  const cfg = await raw.developerModeConfig.create({ data: { taskId } });
  const session = await raw.agentSession.create({
    data: { configId: cfg.id, worktreePath: '/wt' },
  });
  await raw.agentExecution.create({
    data: {
      sessionId: session.id,
      command: 'verify',
      startedAt: new Date(),
      createdAt: new Date(),
    },
  });
  await raw.workflowFile.create({
    data: { taskId, fileType: 'plan', content: 'plan', sha256: 'p', sizeBytes: 4 },
  });
  await raw.workflowFile.create({
    data: { taskId, fileType: 'verify', content: 'verify body', sha256: 'v1', sizeBytes: 11 },
  });
});
afterAll(disposeDatabase);

const gate = () =>
  runVerifySaveGate({ taskId, currentStatus: 'in_progress', savedContent: 'verify body' });
const repairs = () =>
  raw.workflowTransition.findMany({ where: { taskId, cause: 'verify_repair' } });
const runs = () => raw.juryReviewRun.findMany({ where: { taskId }, orderBy: { id: 'asc' } });
const reasonOf = (row: { metadata: string | null }) =>
  (JSON.parse(row.metadata ?? '{}') as { reason?: string }).reason ?? '';

describe('what is stored on a verifier-fail round', () => {
  test('one verify_repair row carries both reasons, and the run is stored as verifier_fail_round', async () => {
    const result = await gate();
    expect(result).toMatchObject({ replanned: false, verifyRepairBounced: true });
    const rows = await repairs();
    expect(rows).toHaveLength(1);
    const reason = reasonOf(rows[0]);
    expect(reason.startsWith('gate: criterion 2 not met')).toBe(true);
    expect(reason.indexOf(HEADING)).toBeGreaterThan(0);
    expect(reason).toContain('- [blocker] BLOCKER_SUMMARY（根拠: a.ts:1）');
    const stored = await runs();
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ source: 'verifier_fail_round', status: 'applied' });
    expect(stored[0].outcome).toBeNull();
    expect((await raw.task.findUnique({ where: { id: taskId } }))?.juryRunId).toBeNull();
  });

  test('no completion receipt is written, so the next round is reviewed from scratch', async () => {
    await gate();
    const { findJuryGateCompletion } = await import(`${svc}/verify-jury-completion`);
    const run = (await runs())[0];
    const found = await findJuryGateCompletion(taskId, {
      verifySha256: run.verifySha256 ?? '',
      diffFingerprint: 'fp-1',
      criteriaRevision: run.criteriaRevision ?? '',
    });
    expect(found).toBeNull();
  });

  test('the passing round afterwards stores its run as http_save', async () => {
    await gate();
    verifierOk = true;
    review = async () => ({ verdict: 'pass', findings: [], diffFingerprint: 'fp-2' });
    const next = await gate();
    expect(next).toMatchObject({ replanned: false, newStatus: 'verify_done' });
    await runAdversarialDiffReview({
      taskId,
      fileType: 'verify',
      newStatus: 'verify_done',
      verifyGateBlocked: false,
      isConflictResolutionTask: false,
      savedContent: 'verify body',
      preferredBaseBranchForVerify: null,
    });
    expect(reviewCalls).toBe(2);
    expect((await runs()).map((r) => r.source)).toEqual(['verifier_fail_round', 'http_save']);
    expect(await repairs()).toHaveLength(1);
  });

  test('a lock held by another run: one bounce, reason without the section, run stored as busy_skipped', async () => {
    const other = await raw.juryReviewRun.create({
      data: { taskId, source: 'http_save', status: 'running', ownerId: 'someone-else' },
    });
    await raw.task.update({ where: { id: taskId }, data: { juryRunId: other.id } });
    await gate();
    const rows = await repairs();
    expect(rows).toHaveLength(1);
    expect(reasonOf(rows[0])).toBe('gate: criterion 2 not met');
    expect(reviewCalls).toBe(0);
    expect((await runs()).map((r) => r.status)).toContain('busy_skipped');
  });
});

describe('the task moves on while the review runs', () => {
  test('a state change during the review leaves no extra bounce row', async () => {
    review = async () => {
      // Stands in for a re-verify that already passed while the review was running.
      await raw.task.update({ where: { id: taskId }, data: { workflowStatus: 'verify_done' } });
      return { verdict: 'fail', findings: [BLOCKER], diffFingerprint: 'fp-1' };
    };
    const result = await gate();
    expect(await repairs()).toHaveLength(0);
    expect(result).toMatchObject({ replanned: false, verifyRepairBounced: true });
    expect((await raw.task.findUnique({ where: { id: taskId } }))?.workflowStatus).toBe(
      'verify_done',
    );
  });

  test('saving the same failing verdict twice while the review is slow bounces at most once more', async () => {
    review = async () => {
      await new Promise((r) => setTimeout(r, 20));
      return { verdict: 'fail', findings: [BLOCKER], diffFingerprint: 'fp-1' };
    };
    await Promise.all([gate(), gate()]);
    expect((await repairs()).length).toBeLessThanOrEqual(1);
    for (const r of await runs()) expect(r.source).toBe('verifier_fail_round');
  });
});
