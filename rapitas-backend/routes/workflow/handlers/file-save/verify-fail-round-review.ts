/**
 * FileSave Verify Fail-Round Review
 *
 * Runs the adversarial diff review once on a verifier-FAIL round and folds its blocker/major
 * findings into the same bounce reason (task 1955). Not responsible for the bounce itself
 * (attemptVerifyRepair) or for the passing-round review (verify-adversarial-review.ts); the
 * run it records never feeds a completion receipt.
 */
import { prisma } from '../../../../config';
import { createLogger } from '../../../../config/logger';
import { FAIL_ROUND_REVIEW_MARKER } from '../../../../services/workflow/jury-repair-reason';
import type { DiffReviewResult } from '../../../../services/agents/verification/adversarial-diff-review-verdict';

const log = createLogger('routes:workflow:handlers:files');

/** Longest the fail-round review may delay the bounce (lock wait + review together). */
export const FAIL_ROUND_REVIEW_TIMEOUT_MS = 5 * 60 * 1000;

const MAX_SUMMARY_CHARS = 500;

const oneLine = (text: string): string =>
  text.replace(/\s+/g, ' ').trim().slice(0, MAX_SUMMARY_CHARS);

/**
 * Whether attemptVerifyRepair would stop instead of bouncing this round. Read-only: the real
 * cutoffs also WRITE their records, so they cannot be called ahead of the bounce. A mismatch is
 * harmless — a wrong "no cutoff" costs one extra review, a wrong "cutoff" only drops the section.
 * Any failure reads as "no cutoff".
 *
 * @param taskId - Task id / タスクID
 * @param reason - The verifier's reason (never the review text) / 検証役の理由
 * @param verifyContent - The rejected verify.md / 不合格の verify.md
 * @returns True when the bounce would not happen / 差し戻さないなら true
 */
export async function wouldCutOffThisRound(
  taskId: number,
  reason: string,
  verifyContent: string,
): Promise<boolean> {
  try {
    const budget = await import('../../../../services/workflow/verify-self-repair-budget');
    const max = await budget.resolveMaxRepairs();
    if (max === 0 || (await budget.countPriorRepairs(taskId)) >= max) return true;
    const { isTamperOnlyVerdict } =
      await import('../../../../services/workflow/verify-tamper-verdict');
    if (isTamperOnlyVerdict(reason)) return true;
    if ((await budget.detectRepairNonConvergence(taskId, reason, verifyContent)).cutoff)
      return true;
    const { MAX_VERIFY_REPAIR_LIFETIME } =
      await import('../../../../services/workflow/blocked-task-causes');
    if ((await budget.countLifetimeRepairs(taskId)) >= MAX_VERIFY_REPAIR_LIFETIME) return true;
    const { wouldAskAtManyRounds } =
      await import('../../../../services/workflow/verify-rounds-question');
    return await wouldAskAtManyRounds(taskId);
  } catch (err) {
    log.warn(
      { err, taskId },
      '[Workflow] fail-round cutoff pre-check failed — treating as no cutoff',
    );
    return false;
  }
}

/**
 * The reason section for a review: heading plus one line per blocker/major finding.
 * Empty when the review has none, or when it reached no verdict (hold / unknown / null).
 *
 * @param review - The review result / レビュー結果
 * @returns Section text starting with the heading, or '' / 見出し付きの節（無ければ空）
 */
export function buildFailRoundSection(
  review: Pick<DiffReviewResult, 'verdict' | 'findings'> | null,
): string {
  if (!review || (review.verdict !== 'fail' && review.verdict !== 'pass')) return '';
  const listed = (review.findings ?? []).filter(
    (f) =>
      (f.severity === 'blocker' || f.severity === 'major') &&
      f.verification !== 'refuted' &&
      f.deferred !== 'follow_up',
  );
  if (listed.length === 0) return '';
  const lines = listed.map((f) => {
    const grounds =
      f.evidence && !f.needsCheck ? `根拠: ${oneLine(f.evidence)}` : '要確認: 根拠なし';
    return `- [${f.severity}] ${oneLine(f.summary)}（${grounds}）`;
  });
  return `${FAIL_ROUND_REVIEW_MARKER}\n${lines.join('\n')}`;
}

async function runReview(taskId: number, timeoutMs: number): Promise<string> {
  const session = await prisma.agentSession
    .findFirst({
      where: { config: { taskId }, worktreePath: { not: null } },
      orderBy: { createdAt: 'desc' },
      select: { worktreePath: true },
    })
    .catch(() => null);
  const { reviewDiffAdversarially } =
    await import('../../../../services/agents/verification/adversarial-diff-review');
  const review = reviewDiffAdversarially({ taskId, worktreePath: session?.worktreePath });
  // NOTE: A late result is discarded, not applied; its rejection must not go unhandled.
  void review.catch(() => {});
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), timeoutMs);
  });
  try {
    return buildFailRoundSection(await Promise.race([review, timedOut]));
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Run the review under the task's jury lock and return the section for the bounce reason.
 * Never throws: a busy lock, an exception or a timeout all return '' so the bounce goes ahead
 * with the verifier's reason alone.
 *
 * @param taskId - Task id / タスクID
 * @param timeoutMs - Longest wait for the lock and the review / ロック待ちとレビューの上限
 * @returns The section, or '' / 節（無ければ空）
 */
export async function reviewFailRound(
  taskId: number,
  timeoutMs: number = FAIL_ROUND_REVIEW_TIMEOUT_MS,
): Promise<string> {
  const started = Date.now();
  // NOTE: The deadline covers the whole lifecycle (lock wait, run begin/finish, session read, review),
  // not just the review call; a slow DB read must not hold the bounce past the limit.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<string>((resolve) => {
    timer = setTimeout(() => {
      log.warn(
        { taskId, timeoutMs },
        '[Workflow] fail-round review hit its deadline — bouncing without it',
      );
      resolve('');
    }, timeoutMs);
  });
  try {
    return await Promise.race([deadline, runGated(taskId, timeoutMs, started)]);
  } finally {
    clearTimeout(timer);
  }
}

async function runGated(taskId: number, timeoutMs: number, started: number): Promise<string> {
  try {
    const { withTaskJuryGate } =
      await import('../../../../services/workflow/verify-jury-completion');
    const { withJuryRun } = await import('../../../../services/workflow/jury-review-run');
    return await withTaskJuryGate(
      taskId,
      () =>
        withJuryRun(
          { taskId, source: 'verifier_fail_round' },
          async () => {
            // NOTE: No recordJuryGateCompletion here — a pass in this round must not be reusable
            // as the receipt for PR creation; the next round is reviewed from scratch.
            const left = Math.max(timeoutMs - (Date.now() - started), 1);
            return { result: await runReview(taskId, left), seen: { outcome: null } };
          },
          () => '',
        ),
      timeoutMs,
    );
  } catch (err) {
    log.warn(
      { err, taskId },
      '[Workflow] fail-round review skipped — bouncing with the verifier reason',
    );
    return '';
  }
}
