import { parseAcceptanceCriteria } from './review-acceptance-criteria';
/**
 * Adversarial Diff Review — two-reviewer form
 *
 * INDEPENDENT adversarial judging of the agent's FINAL diff — distinct from the
 * implementer's self-reported verify.md (which can hallucinate success). Two
 * blind reviewer seats judge the actual change against plan.md + acceptance
 * criteria; agreement settles it, and only a disagreement brings in a
 * non-voting verifier seat that checks the disputed findings' grounds
 * (two-seat-review.ts). On FAIL the caller bounces the workflow back to the
 * implementer; on 'hold' it parks the task for a human (review-hold.ts).
 *
 * NOTE: This replaced the three-seat majority vote (owner decision 2026-11-10).
 *
 * Availability policy is RISK-GATED on EVIDENCE (jury-unavailable-risk.ts):
 * when no reviewer produced a verdict, or the review errored, low-risk work
 * proceeds ('unknown') but high-risk work is held for a human ('hold') — an
 * unavailable jury must not wave through dangerous changes, and must not
 * bounce work it never judged either. Read-only; runs no git/tools.
 *
 * Research basis (docs/research/autonomous-os-improvement-roadmap.md R1):
 * single LLM judges are near-chance on objective correctness (JudgeBench,
 * arXiv:2410.12784); small heterogeneous juries beat a single frontier judge at
 * a fraction of the cost (PoLL, arXiv:2404.18796); independent votes beat
 * debate/devil's-advocate protocols (arXiv:2508.17536). Per-juror verdicts are
 * recorded to the timeline so future weighting can calibrate each judge against
 * realized task outcomes (Weaver, arXiv:2506.18203).
 */
import { getDiff } from '../orchestrator/git-operations/core/diff-structured';
import { fingerprintDiff } from './review-diff-fingerprint';
import { buildJuryDiffText } from './jury-diff-text';
import { loadJuryMeasurementInputs } from './jury-measurement-inputs';
import { runTwoSeatJury } from './two-seat-jury-run';
// NOTE: The review's event payload and cost write moved to this sibling (file-size split).
import { recordAdversarialReview } from './adversarial-review-record';
import { readWorkflowFile } from '../../workflow/workflow-file-utils';
import { prisma } from '../../../config/database';
import { createLogger } from '../../../config/logger';
import { resolvePreferredBaseBranch } from '../../task/task-resolver';
import { buildDiffReviewPrompt } from './adversarial-diff-review-prompt';
import { decideUnavailableJury, type UnavailableContext } from './jury-unavailable-outcome';
import type { DiffReviewResult } from './adversarial-diff-review-verdict';
const log = createLogger('verification:adversarial-diff-review');

// NOTE: Prompt text and verdict parsing/aggregation moved to sibling modules
// (file-size split); re-exported so existing importers keep working.
export { buildDiffReviewPrompt } from './adversarial-diff-review-prompt';
export {
  parseReviewVerdict,
  aggregateJuryVerdicts,
  isNonVerdictOnlyFail,
} from './adversarial-diff-review-verdict';
export type {
  ReviewVerdict,
  PanelVerdict,
  JurorVerdict,
  DiffReviewResult,
  ReviewFinding,
  FindingSeverity,
} from './adversarial-diff-review-verdict';

export { buildJuryDiffText, type JuryDiffFile } from './jury-diff-text';

/** Whether the adversarial review is enabled (default ON; set 0/false to skip). */
export function isAdversarialReviewEnabled(): boolean {
  const v = (process.env.RAPITAS_ADVERSARIAL_REVIEW || '').trim().toLowerCase();
  return v !== '0' && v !== 'false' && v !== 'off';
}

// NOTE: Juror calls, their timeout and the per-provider timeout history moved
// to juror-call.ts (file-size split); re-exported so existing importers and
// tests keep working.
export {
  JUROR_TIMEOUT_STRIKES,
  JUROR_COOLOFF_MS,
  resetJurorHealth,
  jurorIsRested,
  recordJurorOutcome,
} from './juror-call';

/**
 * Run the adversarial diff review for a task with the two-reviewer jury.
 *
 * Availability: 'unknown' when disabled or no diff. When no reviewer produced
 * a verdict, or the review itself errored, the evidence-based risk decides
 * (decideUnavailableJury): low risk → 'unknown' (proceed, recorded), high
 * risk → 'hold' (a human decides; never a bounce for work nobody judged).
 *
 * @param params.taskId - Task under review. / 対象タスク
 * @param params.worktreePath - The task's git worktree (diff source). / worktree
 * @param params.suppressEventLog - Skip the `adversarial_review` timeline write (dry-run callers record their own `dry_run_executed` event instead, keeping judge-calibration data free of non-production verdicts). / タイムライン記録を抑止する（ドライラン専用）
 * @returns The review result. / レビュー結果
 */
export async function reviewDiffAdversarially(params: {
  taskId: number;
  worktreePath: string | null | undefined;
  suppressEventLog?: boolean;
}): Promise<DiffReviewResult> {
  const { taskId, worktreePath, suppressEventLog } = params;
  if (!isAdversarialReviewEnabled() || !worktreePath) {
    return {
      verdict: 'unknown',
      severity: 0,
      reasons: [],
      judged: false,
      unknownReason: 'disabled',
    };
  }

  // Filled in as the review proceeds, so an exception still has whatever
  // evidence was already read for the risk decision.
  const seen: UnavailableContext = { taskId };
  try {
    // The worktree's ACTUAL fork point, not a guess — resolveBaseRef otherwise
    // tries develop→main→master and takes the first that resolves, which can
    // land on a stale/divergent branch in the target repo (not rapitas itself)
    // and pull in every commit merged into the real base since, misreading
    // pre-existing unrelated features as this task's own scope creep.
    // NOTE: theme.defaultBranch, not AgentExecutionConfig.targetBranch (task
    // 511: that table is only ever populated by the manual settings route and
    // is empty for the entire autonomous pipeline) — resolvePreferredBaseBranch
    // falls back to it only when the theme itself has no default branch set.
    const preferredBaseBranch = await resolvePreferredBaseBranch(taskId);
    const diff = await getDiff(worktreePath, undefined, preferredBaseBranch ?? undefined);
    const diffText = buildJuryDiffText(diff);
    const diffFingerprint = fingerprintDiff(diff);
    seen.changedFiles = diff.map((f) => f.filename);
    seen.diffFingerprint = diffFingerprint;
    if (!diffText.trim()) {
      // No code change to review — the completion gate already governs no-op.
      return { verdict: 'unknown', severity: 0, reasons: [], judged: false };
    }

    const planContent = (await readWorkflowFile(taskId, 'plan')) ?? '';
    seen.planContent = planContent;
    // NOTE: Read once so the reviewers and the verifier seat get the same text; readReportBody fails open to null.
    const { readReportBody } = await import('../../workflow/report-deliverable/report-body');
    const reportBody = await readReportBody(taskId).catch(() => null);
    // NOTE: Read once so both seats judge with the same reason. Dynamic import inside try: a failure must not stop the review.
    let fixReason: string | null = null;
    try {
      const { readLatestFixReason } = await import('../../workflow/screen-mock/screen-mock-store');
      fixReason = await readLatestFixReason(taskId);
    } catch (err) {
      log.warn(
        { err, taskId },
        '[adversarial-review] Fix reason unreadable — reviewing without it',
      );
    }
    const task = await prisma.task
      .findUnique({
        where: { id: taskId },
        select: {
          title: true,
          description: true,
          acceptanceCriteria: true,
          themeId: true,
          goals: true,
          constraints: true,
        },
      })
      .catch(() => null);
    seen.title = task?.title;
    seen.description = task?.description;
    const acceptanceCriteria = parseAcceptanceCriteria(task?.acceptanceCriteria);
    const measured = await loadJuryMeasurementInputs(taskId, { worktreePath, diffFingerprint });

    const taskTitle = task?.title ?? `task-${taskId}`;
    const constraints = parseAcceptanceCriteria(task?.constraints);
    const prompt = buildDiffReviewPrompt({
      taskTitle,
      taskDescription: task?.description,
      // Same JSON-string-array encoding as acceptanceCriteria.
      goals: parseAcceptanceCriteria(task?.goals),
      constraints,
      planContent,
      acceptanceCriteria,
      diffText,
      measuredVerification: measured.measuredVerification,
      verifyClaim: measured.verifyClaim,
      reportBody,
      fixReason,
    });

    // Two blind reviewers (same prompt, separate calls); the verifier seat
    // only on a disagreement, shown only the disputed findings.
    const run = await runTwoSeatJury(
      prompt,
      // worktreePath and the file list feed the verifier's code excerpts.
      {
        taskTitle,
        acceptanceCriteria,
        planContent,
        diffText,
        worktreePath,
        changedFiles: seen.changedFiles,
        reportBody,
        constraints,
        fixReason,
      },
      // A dry run records nothing, so it never enters the light-seat route.
      { taskId, ...(suppressEventLog ? {} : { diff: { files: diff, diffFingerprint } }) },
    );
    const jurors = run.result.jurors ?? [];
    seen.jurors = jurors;
    // Base-satisfied, out-of-criteria and follow_up post-filters (review-post-filters.ts).
    const { applyReviewPostFilters } = await import('./review-post-filters');
    let result = await applyReviewPostFilters(run.result, {
      taskId,
      themeId: task?.themeId ?? null,
      worktreePath,
      preferredBaseBranch,
      planContent,
      changedFiles: seen.changedFiles,
      criteriaCount: acceptanceCriteria.length,
      suppressEventLog,
    });
    if (result.verdict === 'unknown') result = await decideUnavailableJury(seen, result);

    // Durable per-seat record for judge-reliability calibration; skipped for
    // dry runs (suppressEventLog) — a dry-run verdict isn't a realized outcome.
    if (!suppressEventLog) {
      await recordAdversarialReview({ taskId, result, jurors, run, measured, diffFingerprint });
    }

    log.info(
      {
        taskId,
        verdict: result.verdict,
        severity: result.severity,
        seats: (result.seats ?? []).map((s) => `${s.seatId}:${s.verdict}`).join(','),
      },
      '[adversarial-review] Review outcome',
    );
    return { ...result, diffFingerprint };
  } catch (err) {
    // The gate was on and the pipeline broke — distinct from 'disabled',
    // which is the operator switching it off. Same risk policy as an
    // unavailable jury, on whatever evidence was read before the error.
    log.warn({ err, taskId }, '[adversarial-review] Review errored');
    return decideUnavailableJury(seen, {
      verdict: 'unknown',
      severity: 0,
      reasons: [],
      judged: false,
      unknownReason: 'error',
    }).catch(() => ({
      verdict: 'unknown' as const,
      severity: 0,
      reasons: [],
      judged: false,
      unknownReason: 'error' as const,
    }));
  }
}
