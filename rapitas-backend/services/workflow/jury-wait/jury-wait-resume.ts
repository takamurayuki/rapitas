/**
 * jury-wait/jury-wait-resume
 *
 * Drives a `jury_wait_unresolved_findings` hold: retries the diff review, releases the hold when a
 * review settles (the real gate then judges the re-dispatched verifier's save), and hands the task
 * to a human when the review says so or the wait runs out. Not responsible for deciding to wait
 * (agents/verification/jury-unavailable-outcome.ts) or for writing the first hold (review-hold.ts).
 *
 * NOTE: Only the logger is imported statically — the review itself imports the limit from here and
 * the watcher tick loads this module.
 */
import { createLogger } from '../../../config/logger';
import type { DiffReviewResult } from '../../agents/verification/adversarial-diff-review-verdict';
import type { ReviewHoldReason } from '../../agents/verification/jury-seat-types';
import type { ReviewFinding } from '../../agents/verification/review-findings';
import type { HeldWorkflowStatus } from '../review-hold-state';

const log = createLogger('workflow:jury-wait');

/** How long a silent jury is waited for before a human is asked. */
export const JURY_WAIT_LIMIT_MS = 30 * 60_000;

/** Shortest gap between retries: each one adds a review event and a cost row. */
export const JURY_WAIT_RETRY_INTERVAL_MS = 3 * 60_000;

/**
 * The wait ended because a review settled. NOTE: Not the human's resolved cause —
 * many readers take that one as a person's decision.
 */
export const JURY_WAIT_RELEASED_CAUSE = 'adversarial_review_jury_wait_released';

const WAIT_REASON: ReviewHoldReason = 'jury_wait_unresolved_findings';

/** Side effects a test replaces. */
export interface JuryWaitDeps {
  now(): number;
  listHeldTaskIds(): Promise<number[]>;
  runReview(taskId: number, worktreePath: string): Promise<DiffReviewResult>;
  resolveWorktree(taskId: number): Promise<string | null>;
  startVerifier(taskId: number, themeId: number | null): Promise<void>;
  isBusy(taskId: number): Promise<boolean>;
}

const defaultDeps: JuryWaitDeps = {
  now: () => Date.now(),
  listHeldTaskIds: async () => {
    const [{ prisma }, { REVIEW_HOLD_HALT_REASON }] = await Promise.all([
      import('../../../config/database'),
      import('../review-hold-state'),
    ]);
    const rows = await prisma.task.findMany({
      where: {
        haltReason: REVIEW_HOLD_HALT_REASON,
        status: { in: ['in-progress', 'in_progress'] },
      },
      select: { id: true },
    });
    return rows.map((r) => r.id);
  },
  runReview: async (taskId, worktreePath) => {
    const { reviewDiffAdversarially } =
      await import('../../agents/verification/adversarial-diff-review');
    return reviewDiffAdversarially({ taskId, worktreePath });
  },
  resolveWorktree: async (taskId) => {
    const { resolvePublishWorktree } = await import('../publish/workflow-auto-commit-binding');
    return resolvePublishWorktree(taskId);
  },
  startVerifier: async (taskId, themeId) => {
    const { prisma } = await import('../../../config/database');
    if (themeId != null) {
      const run = await prisma.themeAutoRun.findFirst({
        where: { themeId },
        select: { enabled: true },
      });
      // An armed theme picks the task up itself; a second starter would race it.
      if (run?.enabled) return;
    }
    const { WorkflowOrchestrator } = await import('../workflow-orchestrator');
    await WorkflowOrchestrator.getInstance().advanceWorkflow(taskId, 'ja');
  },
  isBusy: async (taskId) => {
    const [{ hasLiveExecution }, { hasVerifyCompletionInFlight }] = await Promise.all([
      import('../workflow-reconciler-undispatchable'),
      import('../verify-completion-inflight'),
    ]);
    return (await hasLiveExecution(taskId)) || hasVerifyCompletionInFlight(taskId);
  },
};

let deps = defaultDeps;
let running: Promise<void> | null = null;
// Lost on restart, which costs at most one early retry; the limit is read from the DB.
const lastAttempt = new Map<number, number>();

/**
 * Test-only: replace the side effects and forget past attempts. null restores the defaults.
 *
 * @param d - Partial deps / 差し替える依存
 */
export function _setJuryWaitDepsForTests(d: Partial<JuryWaitDeps> | null): void {
  deps = d ? { ...defaultDeps, ...d } : defaultDeps;
  lastAttempt.clear();
}

/**
 * Retry or expire every task waiting for its jury. Single-flight; never throws.
 *
 * @returns Settles when this pass is over / この回の完了
 */
export function resumeJuryWaits(): Promise<void> {
  running ??= resumeAll()
    .catch((err: unknown) => {
      log.warn({ err }, '[jury-wait] Pass failed');
    })
    .finally(() => {
      running = null;
    });
  return running;
}

async function resumeAll(): Promise<void> {
  for (const taskId of await deps.listHeldTaskIds()) {
    await resumeTask(taskId).catch((err: unknown) => {
      log.warn({ err, taskId }, '[jury-wait] Resume failed — retrying on a later tick');
    });
  }
}

async function resumeTask(taskId: number): Promise<void> {
  const [{ prisma }, holdState] = await Promise.all([
    import('../../../config/database'),
    import('../review-hold-state'),
  ]);
  const probe = await holdState.probeReviewHold(taskId);
  if (probe.state !== 'held' || probe.hold.reason !== WAIT_REASON) return;
  const heldAt = probe.hold.heldAt ?? 'verify_done';
  const task = await prisma.task.findUnique({
    where: { id: taskId },
    select: { autoRunExcluded: true, themeId: true },
  });
  if (!task || task.autoRunExcluded || (await deps.isBusy(taskId))) return;
  // Retries write no hold, so the newest hold row is still when the wait began.
  const began = await prisma.workflowTransition.findFirst({
    where: { taskId, cause: holdState.REVIEW_HOLD_CAUSE },
    orderBy: { createdAt: 'desc' },
    select: { createdAt: true },
  });
  if (!began) return;

  const now = deps.now();
  if (now - began.createdAt.getTime() >= JURY_WAIT_LIMIT_MS) {
    await switchJuryWaitHold(taskId, heldAt, {
      reason: 'jury_wait_expired',
      detail: `レビュー役が${JURY_WAIT_LIMIT_MS / 60_000}分応答せず、直前の指摘を誰も再確認できていません。`,
      findings: probe.hold.findings,
      severity: probe.hold.severity,
    });
    return;
  }
  // Only in_progress has a verifier to re-run; a released verify_done would read as passed.
  if (heldAt !== 'in_progress') return;
  const last = lastAttempt.get(taskId);
  if (last !== undefined && now - last < JURY_WAIT_RETRY_INTERVAL_MS) return;
  lastAttempt.set(taskId, now);

  const worktree = await deps.resolveWorktree(taskId);
  if (!worktree) return;
  const review = await deps.runReview(taskId, worktree);
  if (review.verdict === 'hold') {
    const human = review.awaitingHuman;
    if (!human || human.reason === WAIT_REASON) return;
    const { capFindingsForStorage } = await import('../../agents/verification/review-findings');
    await switchJuryWaitHold(taskId, heldAt, {
      reason: human.reason,
      detail: human.detail,
      findings: capFindingsForStorage(review.findings),
      severity: review.severity,
    });
    return;
  }
  // 'unknown' (review disabled, empty diff) judged nothing: keep waiting.
  if (review.verdict !== 'pass' && review.verdict !== 'fail') return;
  // The verdict is not applied here: publication and repair belong to the gate.
  if (await releaseJuryWaitHold(taskId, heldAt)) await deps.startVerifier(taskId, task.themeId);
}

/**
 * Run `write` only while the task is still in the wait hold at `heldAt`. A human
 * who resolved the hold meanwhile owns the task, so nothing is written then.
 */
async function whileStillWaiting(
  taskId: number,
  heldAt: HeldWorkflowStatus,
  data: Record<string, unknown>,
  write: (previous: Record<string, unknown>) => { cause: string; metadata: object },
): Promise<boolean> {
  const [{ prisma }, holdState, { parseHoldMetadata }] = await Promise.all([
    import('../../../config/database'),
    import('../review-hold-state'),
    import('../review-hold-records'),
  ]);
  return prisma.$transaction(async (tx) => {
    const latest = await tx.workflowTransition.findFirst({
      where: { taskId, cause: holdState.REVIEW_HOLD_CAUSE },
      orderBy: { createdAt: 'desc' },
      select: { metadata: true },
    });
    const previous = parseHoldMetadata(latest?.metadata);
    if (previous.holdReason !== WAIT_REASON) return false;
    const changed = await tx.task.updateMany({
      where: { id: taskId, workflowStatus: heldAt, haltReason: holdState.REVIEW_HOLD_HALT_REASON },
      data,
    });
    if (changed.count !== 1) return false;
    const { cause, metadata } = write(previous);
    await tx.workflowTransition.create({
      data: {
        taskId,
        fromStatus: heldAt,
        toStatus: heldAt,
        actor: 'system',
        cause,
        phase: 'verify',
        metadata: JSON.stringify(metadata),
      },
    });
    return true;
  });
}

/**
 * Turn the wait hold into a hold a human must resolve.
 *
 * @param taskId - Waiting task / 待機中のタスク
 * @param heldAt - Workflow status the hold sits at / 保留している状態
 * @param next - New reason and what to show / 新しい理由と表示内容
 * @returns False when the task is no longer waiting / 待機中でなければ false
 */
export async function switchJuryWaitHold(
  taskId: number,
  heldAt: HeldWorkflowStatus,
  next: {
    reason: ReviewHoldReason;
    detail: string;
    findings: ReviewFinding[];
    severity?: number;
  },
): Promise<boolean> {
  const record = {
    holdReason: next.reason,
    detail: next.detail,
    findings: next.findings,
    ...(next.severity != null ? { severity: next.severity } : {}),
    source: 'jury_wait_resume',
  };
  const switched = await whileStillWaiting(
    taskId,
    heldAt,
    {
      haltedAt: new Date(),
      resumeCondition: `${next.detail} 解消: 指摘を受け入れて修復へ回す、または上書きして先へ進める。`,
    },
    (previous) => ({
      cause: 'adversarial_review_awaiting_human',
      metadata: {
        ...record,
        switchedFrom: WAIT_REASON,
        // An override is checked against the criteria of the held review.
        ...(previous.criteriaRevision ? { criteriaRevision: previous.criteriaRevision } : {}),
      },
    }),
  );
  if (!switched) return false;
  const { appendHoldEvent } = await import('../review-hold-records');
  await appendHoldEvent('review_hold', taskId, record);
  log.warn({ taskId, reason: next.reason }, '[jury-wait] Handed to a human');
  return true;
}

/**
 * Lift the wait hold because a review settled.
 *
 * @param taskId - Waiting task / 待機中のタスク
 * @param heldAt - Workflow status the hold sits at / 保留している状態
 * @returns False when the task is no longer waiting / 待機中でなければ false
 */
export async function releaseJuryWaitHold(
  taskId: number,
  heldAt: HeldWorkflowStatus,
): Promise<boolean> {
  const released = await whileStillWaiting(
    taskId,
    heldAt,
    { haltReason: null, haltedAt: null, resumeCondition: null },
    () => ({ cause: JURY_WAIT_RELEASED_CAUSE, metadata: { source: 'jury_wait_resume' } }),
  );
  if (released) log.info({ taskId }, '[jury-wait] Review settled — hold released');
  return released;
}
