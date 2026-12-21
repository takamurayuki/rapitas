/**
 * verifier-ground-truth
 *
 * Runs the automated lint/typecheck/test gate on the agent's worktree, records
 * the measurement and renders the GROUND TRUTH block for the verifier prompt.
 * When the verify draft is enabled it appends the machine-filled draft after
 * the block, and ends with the job's claim template (or why there is none). It
 * does not assemble the rest of the verifier context.
 */
import { prisma } from '../../config/database';
import { readWorkflowFile } from './workflow-file-utils';
import { NOT_REVIEW_COST_ROW } from '../agents/review-cost-rows';
import { taskExecutionFilter } from './auto-run/task-execution-sessions';
import { isVerifyDraftEnabled } from './verify-draft/verify-draft-config';
import { buildVerifyDraft, fromVerificationResult } from './verify-draft/verify-draft-build';
import {
  VerificationRefusedError,
  refusedGroundTruthBlock,
  refusedMeasurement,
} from './verification-refusal';
import {
  claimTemplateGapSection,
  jobClaimTemplateSection,
} from './verifier-claim-template-section';
import { extractPlanCompletionLines, jobReuseTableSection } from './verifier-reuse-table-section';

/**
 * Acceptance criteria as they stand now (task text and the plan's completion section).
 * NOTE: re-read after the job, not reused from the start of the build: the plan can change
 * between the first read and the job, and the table must judge what the job measured.
 * Returns null when the criteria cannot be read: no table is handed over then, because an
 * unknown set of criteria must not be taken as naming nothing and ban a check the criteria name.
 */
async function currentCriteria(
  taskId: number,
  description: string | null,
  planBefore: string | null,
): Promise<string[] | null> {
  try {
    const { resolveAcceptanceCriteria } =
      await import('../agents/verification/acceptance-self-check');
    // NOTE: no .catch here — a failed read must not look like "the criteria name nothing".
    // The plan row is read directly because readWorkflowFile turns a DB error into null, which
    // cannot be told from "no plan"; it is only used for the legacy-file fallback when no row exists.
    const [planRow, row] = await Promise.all([
      prisma.workflowFile.findUnique({
        where: { taskId_fileType: { taskId, fileType: 'plan' } },
        select: { content: true },
      }),
      prisma.task.findUnique({ where: { id: taskId }, select: { acceptanceCriteria: true } }),
    ]);
    const plan = planRow ? planRow.content : await readWorkflowFile(taskId, 'plan');
    // NOTE: the task row cannot be absent; a plan seen at the first read and gone now is a failed read.
    if (!row || (planBefore && !plan)) return null;
    return [
      ...resolveAcceptanceCriteria({ acceptanceCriteria: row.acceptanceCriteria, description }),
      ...extractPlanCompletionLines(plan),
    ];
  } catch {
    return null;
  }
}

async function reuseSection(
  taskId: number,
  description: string | null,
  planBefore: string | null,
  viaJob: Awaited<ReturnType<typeof measureThroughJob>>,
  language: 'ja' | 'en',
  worktreePath: string,
): Promise<string> {
  // NOTE: only the job path has a runId to cite; the direct path keeps its old text.
  if (!viaJob || viaJob instanceof VerificationRefusedError) return '';
  const criteria = await currentCriteria(taskId, description, planBefore);
  if (criteria === null) return '';
  return jobReuseTableSection(taskId, viaJob.runId, criteria, language, worktreePath);
}

/** Newest real run of the task (the one whose output is being measured), for audit. */
async function latestRunExecutionId(taskId: number): Promise<number | null> {
  try {
    // NOTE: Session ids first — the relation filter scanned AgentExecution on SQLite.
    const ofTask = await taskExecutionFilter(prisma, taskId);
    if (!ofTask) return null;
    const row = await prisma.agentExecution.findFirst({
      where: { ...NOT_REVIEW_COST_ROW, ...ofTask },
      orderBy: { createdAt: 'desc' },
      select: { id: true },
    });
    return row?.id ?? null;
  } catch {
    return null;
  }
}

/**
 * Run the gate as a recorded verification job (same inputs and record as the
 * verifier's own run-verification), with its runId; null when the job path is unavailable.
 * A refusal is returned, not swallowed: the direct fallback would measure the
 * very merge the job refused to measure.
 */
async function measureThroughJob(taskId: number, worktreePath: string) {
  try {
    const runner = await import('./verification-job-runner');
    const { runId, cacheInputsBefore, keyBefore } = await runner.beginVerificationRun(
      taskId,
      worktreePath,
    );
    const result = await runner.runVerificationGateAndRecord(
      taskId,
      runId,
      worktreePath,
      cacheInputsBefore,
      keyBefore,
    );
    return result ? { runId, result } : null;
  } catch (err) {
    return err instanceof VerificationRefusedError ? err : null;
  }
}

/**
 * Measure the worktree and render the GROUND TRUTH block.
 *
 * GROUND TRUTH: the verifier was observed FABRICATING "全テスト通過 224/224" for
 * work whose tests actually fail, so verify.md is anchored to the real result.
 * Fail-soft: if the verifier crashes/skips, the verifier falls back to self-report.
 *
 * @param p - Task, worktree, base branch, diff identity and language. / 入力一式
 * @returns The block, or an empty string when nothing was measured. / ブロック（無ければ空）
 */
export async function buildGroundTruthBlock(p: {
  taskId: number;
  task: { title: string; description: string | null };
  language: 'ja' | 'en';
  worktreePath: string;
  preferredBaseBranch: string | null | undefined;
  diffFingerprint: string | null;
}): Promise<string> {
  const { taskId, task, language, worktreePath } = p;
  try {
    const [
      { runAutomatedVerification, renderVerificationMarkdown, requiresTestsForTask },
      { resolveAcceptanceCriteria },
      planForGate,
      taskRowForGate,
    ] = await Promise.all([
      import('../agents/verification/automated-verifier'),
      import('../agents/verification/acceptance-self-check'),
      readWorkflowFile(taskId, 'plan'),
      // Acceptance criteria for the ADVISORY acceptance self-check (task
      // 617) — its criterion↔diff mapping rides the GROUND TRUTH block
      // into verify.md, persisting the correspondence for later audit.
      prisma.task
        .findUnique({ where: { id: taskId }, select: { acceptanceCriteria: true } })
        .catch(() => null),
    ]);
    const gateCriteria = resolveAcceptanceCriteria({
      acceptanceCriteria: taskRowForGate?.acceptanceCriteria ?? null,
      description: task.description,
    });
    // NOTE: measured as a recorded verification job, so the verifier's own run on
    // the same code reuses it instead of running the gate again (2026-12-07).
    const viaJob = await measureThroughJob(taskId, worktreePath);
    const refusal = viaJob instanceof VerificationRefusedError ? viaJob.message : null;
    const measured =
      (viaJob instanceof VerificationRefusedError
        ? refusedMeasurement(viaJob.message)
        : viaJob?.result) ??
      (await runAutomatedVerification(worktreePath, {
        planContent: planForGate ?? undefined,
        preferredBaseBranch: p.preferredBaseBranch,
        taskId,
        acceptanceCriteria: gateCriteria.length > 0 ? gateCriteria : undefined,
        taskText: `${task.title}\n${task.description ?? ''}`,
        // NOTE: Same expression as the enforced gate (verification-gate.ts), so
        // coverage / red-state are measured here too and a below-tier relief
        // (task 1589) rests on the same check set the gate would run.
        requireTests: requiresTestsForTask(`${task.title}\n${task.description ?? ''}`),
      }).catch(() => null));
    if (!measured) return '';
    // NOTE: Kept server-side as raw data so the adversarial jury can read
    // the measurement without the verifier's own prose (independence).
    const { recordVerificationMeasurement } =
      await import('../agents/verification/verification-measurement-record');
    await recordVerificationMeasurement(taskId, measured, {
      worktreePath,
      diffFingerprint: p.diffFingerprint,
      executionId: await latestRunExecutionId(taskId),
    }).catch(() => {});
    // No verify draft either: there is nothing measured to fill it with.
    if (refusal) {
      const gap = claimTemplateGapSection(language, { kind: 'refused', detail: refusal });
      return `${refusedGroundTruthBlock(language, refusal)}\n\n${gap}`;
    }
    const header =
      language === 'ja'
        ? '# 自動検証の実測結果（worktree で実行済み・GROUND TRUTH）'
        : '# Automated verification — MEASURED on the worktree (GROUND TRUTH)';
    const rule =
      language === 'ja'
        ? `> **これは worktree に対し実際に実行した lint/型/テストの結果です（総合: ${measured.ok ? '✅ 合格' : '❌ 失敗'}）。** verify.md の「テスト結果」「品質メトリクス」「総合判定」はこの実測と矛盾してはならない。実測が ❌ なら verify.md も ❌ 検証失敗 とし、合格を捏造しないこと。実測が ✅ なら自信を持って合格と記載してよい。`
        : `> **These are lint/type/test results actually RUN on the worktree (overall: ${measured.ok ? '✅ pass' : '❌ fail'}).** verify.md's test-results / quality-metrics / overall verdict MUST NOT contradict this. If measured ❌, mark verify.md ❌ Fail — never fabricate a pass. If measured ✅, you may confidently report pass.`;
    const block = `${header}\n\n${rule}\n\n${renderVerificationMarkdown(measured)}`;
    // Default off: no draft section between the measurement and the claim template.
    const body = isVerifyDraftEnabled()
      ? `${block}\n\n${buildVerifyDraft(fromVerificationResult(measured))}`
      : block;
    // NOTE: an API verifier cannot GET the job, so the template travels in its context.
    const claim =
      viaJob && !(viaJob instanceof VerificationRefusedError)
        ? await jobClaimTemplateSection(taskId, viaJob.runId, language)
        : claimTemplateGapSection(language, { kind: 'job-unavailable' });
    // NOTE: only the job path has a runId to cite; the direct path keeps its old text.
    const reuse = await reuseSection(
      taskId,
      task.description,
      planForGate,
      viaJob,
      language,
      worktreePath,
    );
    return `${body}\n\n${claim}${reuse ? `\n\n${reuse}` : ''}`;
  } catch {
    // Fail-soft — verify.md can still be written from the agent's own checks.
    return '';
  }
}
