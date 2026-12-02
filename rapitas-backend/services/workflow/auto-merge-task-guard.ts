/**
 * auto-merge-task-guard
 *
 * Recheck durable task/theme state and the persisted stop intent at each
 * asynchronous publication boundary of the auto-merge watcher.
 * Not responsible for candidate discovery or the merge itself.
 */
import { prisma } from '../../config/database';
import { createLogger } from '../../config/logger';
import { isLatestExecutionCancelled } from './publication-cancellation-guard';
import { hasUnresolvedLateFailVerify } from './late-fail-verify/state';
import { evaluateHeadUnchangedHold } from './ci-repair-round/head-unchanged';

const log = createLogger('workflow:auto-merge-task-guard');

// NOTE: Task 1660 — the guard used to withhold silently, so a task held for 4h
// (1569) left nothing in the watcher log. Last reason per task/mode, so each
// distinct reason is logged once; cleared when the guard lets the task through.
const lastReason = new Map<string, string>();

/**
 * Whether the watcher may still merge / complete this task right now.
 *
 * Fails CLOSED on any DB error: a merge is irreversible, so an unreadable
 * state must not be read as permission. Logs the withholding reason once per
 * change of reason.
 *
 * @param taskId - Candidate task. / 対象タスクID
 * @param opts.mergeLanded - The PR is already merged; only a stop withholds the completion. / マージ済み
 * @returns True when the merge/completion may proceed. / 続行してよい場合 true
 */
export async function canContinueAutoMerge(
  taskId: number,
  opts: { mergeLanded?: boolean } = {},
): Promise<boolean> {
  const key = `${taskId}:${opts.mergeLanded ? 'landed' : 'merge'}`;
  let reason: string | null;
  let err: unknown = null;
  try {
    reason = await evaluate(taskId, opts);
  } catch (e) {
    reason = 'guard_error';
    err = e;
  }
  if (reason == null) {
    lastReason.delete(key);
    return true;
  }
  if (lastReason.get(key) !== reason) {
    lastReason.set(key, reason);
    const fields = { taskId, reason, mergeLanded: !!opts.mergeLanded };
    if (err) log.warn({ ...fields, err }, '[auto-merge-guard] merge withheld');
    else log.info(fields, '[auto-merge-guard] merge withheld');
  }
  return false;
}

/**
 * The first condition that withholds the merge, or null when it may proceed.
 *
 * @param taskId - Candidate task / 対象タスクID
 * @param opts.mergeLanded - The PR is already merged / マージ済み
 * @returns Reason code, or null / 止める理由、続行可なら null
 * @throws When the DB cannot be read (the caller fails closed) / 読めない場合
 */
async function evaluate(taskId: number, opts: { mergeLanded?: boolean }): Promise<string | null> {
  const task = await prisma.task.findUnique({
    where: { id: taskId },
    select: { status: true, themeId: true, workflowStatus: true },
  });
  if (!task) return 'task_missing';
  if (!['in-progress', 'in_progress', 'done', 'completed'].includes(task.status))
    return 'task_not_active';
  // NOTE: The auto-run toggle governs what the watcher STARTS (a merge). A
  // merge someone already made is a fact; a task run by hand while auto-run
  // was off stayed at verify_done after its PR merged (trial #1499).
  if (task.themeId != null && !opts.mergeLanded) {
    const run = await prisma.themeAutoRun.findFirst({
      where: { themeId: task.themeId },
      select: { enabled: true, status: true },
    });
    if (run && (!run.enabled || run.status !== 'running')) return 'auto_run_off';
  }
  // A stop can land while the task row still reads in-progress (stop-task-agents
  // cancels the EXECUTION; task.status is not always flipped). Only the LATEST
  // execution counts, so a task stopped once and legitimately re-run is not
  // blocked forever by that history (task 895).
  if (await isLatestExecutionCancelled(taskId)) return 'execution_cancelled';
  // NOTE: Task 1599 — a CI-repair fix is pushed BEFORE the verifier now, so CI can
  // go green while the verify save's quality gate / adversarial review still runs.
  // Read after the stop check so its findFirst calls stay first (existing tests).
  if (!opts.mergeLanded && ['in-progress', 'in_progress'].includes(task.status)) {
    const unsettled = await ciRepairUnsettledReason(taskId, task.workflowStatus ?? null);
    if (unsettled) return `ci_repair_unsettled:${unsettled}`;
  }
  // Task 1663: also for a landed merge — a failed verification is not completion.
  if (await hasUnresolvedLateFailVerify(taskId)) return 'late_fail_verify';
  return null;
}

/**
 * In a CI-repair round, why the latest verification has not yet reached the
 * merge hold: no hold at all, a hold older than the newest `ci_repair` whose
 * round changed something, or a verify save newer than the newest hold. Read
 * from transitions so a restart cannot lose it.
 *
 * @param taskId - Candidate task / 対象タスクID
 * @param workflowStatus - Current workflow status / 現在のワークフロー状態
 * @returns Sub-reason when the merge must wait, else null / 待つべき理由、無ければ null
 * @throws When the transition log cannot be read (the caller fails closed) / 読めない場合
 */
async function ciRepairUnsettledReason(
  taskId: number,
  workflowStatus: string | null,
): Promise<string | null> {
  const latest = (cause: string) =>
    prisma.workflowTransition.findFirst({
      where: { taskId, cause },
      orderBy: { createdAt: 'desc' },
      select: { createdAt: true },
    });
  const repair = await latest('ci_repair');
  if (!repair) return null;
  const hold = await latest('verify_awaiting_required_merge');
  if (!hold) return 'no_hold';
  if (hold.createdAt.getTime() <= repair.createdAt.getTime()) {
    // NOTE: Task 1660 — a repair that left the PR head unchanged (flaky re-run)
    // records no new hold, so the earlier one must still count; 1569 sat 4h.
    const held = await evaluateHeadUnchangedHold(taskId, workflowStatus, hold.createdAt);
    return held.ok ? null : held.reason;
  }
  const save = await latest('file_saved:verify');
  return save && save.createdAt.getTime() > hold.createdAt.getTime() ? 'reverify_pending' : null;
}
