/**
 * no-change-shortcut.completion.test
 *
 * Task 2023: a confirmed shortcut completes as verify_no_change_confirmed on
 * every publication path, whatever the PR setting, and closes its concern.
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  addRun,
  causesOf,
  db,
  dispose,
  saveFile,
  seedResearched,
  taskRow,
} from './no-change-shortcut.test-helpers';

/** What the mocked publication reports. */
const publish = { requested: true };
const published = () =>
  publish.requested
    ? {
        requested: { autoCommit: true, autoCreatePR: true },
        autoCommitResult: { success: true, filesChanged: 0 },
        autoPRResult: { success: false, error: 'No commits between develop and task' },
      }
    : { requested: { autoCommit: false, autoCreatePR: false } };

// The completion's outcome evaluation is out of scope here; keep the real one off.
mock.module('../completion-outcome', () => ({ recordCompletionOutcome: async () => {} }));
const { replanSnapshotDigest } = await import('../requirement-replan-evidence');
mock.module('../requirement-replan-review', () => ({
  reviewRequirementReplan: async (snapshot: Parameters<typeof replanSnapshotDigest>[0]) => ({
    verdict: { kind: 'no_mismatch', reason: 'ok' },
    snapshotDigest: replanSnapshotDigest(snapshot),
    durationMs: 1,
    tokensUsed: 1,
    modelName: null,
  }),
}));
mock.module('../../../routes/workflow/workflow-auto-commit', () => ({
  performAutoCommitAndPR: async () => published(),
  isNoChangeCompletion: ({ errorBlob }: { errorBlob: string }) => errorBlob.includes('No commits'),
  countCommitsAhead: async () => 0,
}));
mock.module('../verify-fallback-jury-gate', () => ({
  runFallbackJuryGate: async () => ({ stop: false }),
}));
const eligibility = await import('../verifier-eligibility');
mock.module('../verifier-eligibility', () => ({
  ...eligibility,
  holdIfVerifierIneligible: async () => ({ outcome: 'ok' }),
}));
mock.module('../verifier-completion-check', () => ({
  verifierConfirmedForCompletion: async () => true,
}));
mock.module('../../notes/deliverables/deliverable-completion', () => ({
  onTaskCompleted: () => {},
  recordTaskCompletionTx: async () => {},
}));

const { runPreflight } = await import('../workflow-orchestrator-preflight');
const { resolveVerifyPhaseStatus } = await import('../workflow-cli-executor-verify-gate');
const { runVerifyCommitPrPipeline } =
  await import('../../../routes/workflow/handlers/file-save/verify-commit-pr-pipeline');
const { attemptRequirementReplan } = await import('../requirement-replan-service');
const { settlePublication } = await import('../publish/publication-settle');

type Client = Parameters<typeof attemptRequirementReplan>[0];
const client = db as unknown as Client;

afterAll(dispose);
beforeEach(() => {
  publish.requested = true;
});

const CONFIRMED = '# 検証レポート\n\n## 結論: 修正不要\n\n既存実装で対応済みです。\n';
const TITLE = '昇格処理が終了済みの懸念をもう一度タスクにしてしまう';

/** A shortcut task whose verifier saved a confirming report, with its origin concern. */
async function scene() {
  const seeded = await seedResearched({ task: { autoCreatedFromBacklog: true } });
  const concern = await db.knowledgeEntry.create({
    data: {
      sourceType: 'concern',
      sourceId: `task_${seeded.taskId}`,
      title: TITLE,
      content: TITLE,
      contentHash: crypto.randomUUID(),
      category: 'bug',
      tags: '["severity:medium"]',
      themeId: seeded.themeId,
      confidence: 0.5,
      forgettingStage: 'active',
    },
  });
  await runPreflight(seeded.taskId);
  await addRun(seeded.taskId, 'workflow-verifier', { worktreePath: seeded.worktree });
  await saveFile(seeded.taskId, 'verify', CONFIRMED);
  return { ...seeded, concernId: concern.id };
}

async function expectConfirmed(s: Awaited<ReturnType<typeof scene>>) {
  const task = await taskRow(s.taskId);
  expect(task.workflowStatus).toBe('completed');
  const causes = await causesOf(s.taskId);
  expect(causes).toContain('verify_no_change_confirmed');
  expect(causes).not.toContain('verify_passed');
  expect(causes).not.toContain('phase_completed:planner');
  expect(causes).not.toContain('phase_completed:implementer');
  const concern = await db.knowledgeEntry.findUniqueOrThrow({ where: { id: s.concernId } });
  expect(concern.sourceId).toBe('resolved');
  expect(concern.tags).toContain(`no-change-task:${s.taskId}`);
}

const viaCli = (s: Awaited<ReturnType<typeof scene>>) =>
  resolveVerifyPhaseStatus({
    taskId: s.taskId,
    transition: { role: 'verifier', outputFile: 'verify', nextStatus: 'verify_done' },
    session: { id: 1 },
    currentWfStatus: 'in_progress',
    fileContent: CONFIRMED,
    validation: { ok: true, severity: 0, summary: '' },
    resolvedWorktreePath: s.worktree,
  } as never);

/** The HTTP save path: review admitted, status at verify_done, then the pipeline. */
async function viaApi(s: Awaited<ReturnType<typeof scene>>) {
  const { advanceReviewedVerify } = await import('../requirement-replan-commit');
  const reviewed = await attemptRequirementReplan(client, s.taskId);
  const receipt = await advanceReviewedVerify(client, reviewed.completionReceipt!);
  return runVerifyCommitPrPipeline({
    completionReceipt: receipt,
    taskId: s.taskId,
    savedContent: CONFIRMED,
    preferredBaseBranchForVerify: 'develop',
  });
}

const viaOverride = async (s: Awaited<ReturnType<typeof scene>>) => {
  await db.task.update({ where: { id: s.taskId }, data: { workflowStatus: 'verify_done' } });
  return settlePublication({
    taskId: s.taskId,
    verifyContent: CONFIRMED,
    source: 'test',
    metadata: {},
    acpr: published() as never,
    publisher: {
      isNoChangeCompletion: () => publish.requested,
      handleVerifyGateBlocked: async () => ({}),
    },
  });
};

describe('confirmed shortcut completion', () => {
  for (const requested of [true, false]) {
    const label = requested ? 'PR要求あり' : 'PR要求なしでもverify_no_change_confirmedで完了する';

    test(`CLI: ${label}`, async () => {
      publish.requested = requested;
      const s = await scene();
      expect(await viaCli(s)).toBe('completed');
      await expectConfirmed(s);
    }, 30_000);

    test(`API: ${label}`, async () => {
      publish.requested = requested;
      const s = await scene();
      expect((await viaApi(s)).newStatus).toBe('completed');
      await expectConfirmed(s);
    }, 30_000);

    test(`上書きの公開: ${label}`, async () => {
      publish.requested = requested;
      const s = await scene();
      expect(await viaOverride(s)).toBe('completed');
      await expectConfirmed(s);
    }, 30_000);
  }

  test('検証役の変更は取り下げて残す', async () => {
    const s = await scene();
    writeFileSync(join(s.worktree!, 'fix.txt'), 'x\n');
    expect(await viaCli(s)).toBe('research_done');
    expect((await taskRow(s.taskId)).workflowStatus).toBe('research_done');
    expect(await causesOf(s.taskId)).toContain('no_change_shortcut_withdrawn');
    expect(await Bun.file(join(s.worktree!, 'fix.txt')).exists()).toBe(true);
  }, 30_000);

  test('API でも検証役の変更は取り下げる', async () => {
    const s = await scene();
    writeFileSync(join(s.worktree!, 'fix.txt'), 'x\n');
    expect((await viaApi(s)).newStatus).toBe('research_done');
    expect((await taskRow(s.taskId)).workflowStatus).toBe('research_done');
  }, 30_000);

  test('印の無いタスクは今までどおり verify_passed', async () => {
    publish.requested = false;
    const seeded = await seedResearched({ research: '本文だけ' });
    await db.task.update({
      where: { id: seeded.taskId },
      data: { workflowStatus: 'in_progress' },
    });
    await saveFile(seeded.taskId, 'plan', '# 計画');
    await saveFile(seeded.taskId, 'verify', CONFIRMED);
    expect(await viaCli({ ...seeded, concernId: 0 })).toBe('completed');
    expect(await causesOf(seeded.taskId)).toContain('verify_passed');
  }, 30_000);
});

describe('verifier floor inside the shortcut', () => {
  test('近道中は調査役の格以上を検証役に求める', async () => {
    const judge = async (researcher: string, verifier: string) => {
      const seeded = await seedResearched();
      await db.agentExecution.updateMany({
        where: { command: 'workflow-researcher' },
        data: { modelName: researcher },
      });
      await runPreflight(seeded.taskId);
      await addRun(seeded.taskId, 'workflow-verifier', { modelName: verifier });
      return (await eligibility.judgeVerifierEligibility(seeded.taskId)).status;
    };
    expect(await judge('claude-sonnet-5-5', 'claude-sonnet-5-5')).toBe('eligible');
    expect(await judge('claude-opus-5-5', 'claude-haiku-5-5')).not.toBe('eligible');
  }, 30_000);
});
