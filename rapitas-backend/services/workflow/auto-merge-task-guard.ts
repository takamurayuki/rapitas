/**
 * auto-merge-task-guard
 *
 * Recheck durable task/theme state and the persisted stop intent at each
 * asynchronous publication boundary of the auto-merge watcher, and — right
 * before a merge is sent — whether the PR still waits on a person (task 1537).
 * Not responsible for candidate discovery or the merge itself.
 */
import { prisma } from '../../config/database';
import { createLogger } from '../../config/logger';
import { isLatestExecutionCancelled } from './publication-cancellation-guard';
import type { PrDecisionSnapshot } from './auto-run/open-pr-files-cache-decision';
import type { AppApprovalReader } from '../supervision/decision-inbox-pr-approval';
import { hasUnresolvedLateFailVerify } from './late-fail-verify/state';
import { evaluateHeadUnchangedHold } from './ci-repair-round/head-unchanged';
import { AUTO_MERGE_HELD_CAUSE } from './record-only-causes';
import { recordTransition } from './transition-recorder';
import { readHoldStatus } from './auto-merge-steps/hold-status';
import { isPublishWaitOpen } from './github-outage/publish-wait-records';

const log = createLogger('workflow:auto-merge-task-guard');

// NOTE: Task 1660 — the guard used to withhold silently, so a task held for 4h
// (1569) left nothing in the watcher log. Last reason per task/mode, so each
// distinct reason is logged once; cleared when the guard lets the task through.
const lastReason = new Map<string, string>();

const UNSETTLED_PREFIX = 'ci_repair_unsettled:';
/** `metadata.source` of the guard's own rows; hold-record's rows are not duplicates of them. */
const HOLD_SOURCE = 'canContinueAutoMerge';
// `taskId:reason` being recorded now, so overlapping calls cannot both insert the row.
const recording = new Set<string>();

/**
 * Whether the watcher may still merge / complete this task right now.
 *
 * Fails CLOSED on any DB error: a merge is irreversible, so an unreadable
 * state must not be read as permission. Logs the withholding reason once per
 * change of reason. A `ci_repair_unsettled` refusal is warned and also kept as
 * a transition, once per repair round and reason, whatever the PR's checks say.
 * NOTE: that row is record-only; no merge decision reads it.
 *
 * @param taskId - Candidate task. / 対象タスクID
 * @param opts.mergeLanded - The PR is already merged; only a stop withholds the completion. / マージ済み
 * @param opts.onRefuse - Receives the reason on every refusal, not only on a change. / 拒否理由の受け取り
 * @returns True when the merge/completion may proceed. / 続行してよい場合 true
 */
export async function canContinueAutoMerge(
  taskId: number,
  opts: { mergeLanded?: boolean; onRefuse?: (reason: string) => void } = {},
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
  opts.onRefuse?.(reason);
  const unsettled = reason.startsWith(UNSETTLED_PREFIX);
  // A new row also warns: a new round may repeat the reason without the guard passing between.
  const recorded = unsettled && (await recordUnsettledHold(taskId, reason));
  if (recorded || lastReason.get(key) !== reason) {
    lastReason.set(key, reason);
    const fields = { taskId, reason, mergeLanded: !!opts.mergeLanded };
    if (err) log.warn({ ...fields, err }, '[auto-merge-guard] merge withheld');
    // The file log drops info, and this hold needs to be traceable later.
    else if (unsettled) log.warn(fields, '[auto-merge-guard] merge withheld');
    else log.info(fields, '[auto-merge-guard] merge withheld');
  }
  return false;
}

/**
 * Keep an unsettled-round refusal as an `auto_merge_held` transition, unless the
 * newest repair round already has the guard's row for this reason. Never throws:
 * a failed record must not change the verdict, and the next refusal retries.
 *
 * @param taskId - Held task / 保留したタスク
 * @param reason - Full guard reason code / ガードの理由コード
 * @returns True when a row was submitted for writing / 行の書き込みを行った場合 true
 */
async function recordUnsettledHold(taskId: number, reason: string): Promise<boolean> {
  const inFlight = `${taskId}:${reason}`;
  if (recording.has(inFlight)) return false;
  recording.add(inFlight);
  try {
    const repair = await prisma.workflowTransition.findFirst({
      where: { taskId, cause: 'ci_repair' },
      orderBy: { createdAt: 'desc' },
      select: { createdAt: true },
    });
    if (!repair) return false;
    // Read from the DB, not memory: "once per round" has to survive a restart.
    const rows = await prisma.workflowTransition.findMany({
      where: { taskId, cause: AUTO_MERGE_HELD_CAUSE, createdAt: { gt: repair.createdAt } },
      select: { metadata: true },
    });
    if (rows.some((row) => isSameGuardHold(row.metadata, reason))) return false;
    const status = await readHoldStatus(taskId);
    await recordTransition({
      taskId,
      fromStatus: status,
      toStatus: status,
      actor: 'system',
      cause: AUTO_MERGE_HELD_CAUSE,
      phase: 'verify',
      metadata: { reason, source: HOLD_SOURCE },
    });
    return true;
  } catch (err) {
    // NOTE: `heldReason`, not `reason` — this reports the record failing, not a refusal.
    log.warn({ err, taskId, heldReason: reason }, '[auto-merge-guard] could not record the hold');
    return false;
  } finally {
    recording.delete(inFlight);
  }
}

function isSameGuardHold(metadata: string | null, reason: string): boolean {
  try {
    const meta = JSON.parse(metadata ?? '{}') as { reason?: unknown; source?: unknown };
    return meta.source === HOLD_SOURCE && meta.reason === reason;
  } catch {
    return false;
  }
}

/** The PR a merge is about to be sent for, as the candidate selected it (task 1537). */
export interface PreMergeTarget {
  taskId: number;
  prNumber: number;
  /** `owner/repo` of the selected PR row. */
  repository: string;
  cwd: string;
}

/** Verdict of {@link checkPreMergeDecision}. `headSha` is the head the merge must match. */
export type PreMergeVerdict =
  | { ok: true; headSha: string }
  | {
      ok: false;
      reason: 'awaiting_human_approval' | 'lookup_failed' | 'excluded' | 'stopped';
    };

/** Injectable reads, so tests never call GitHub. */
export interface PreMergeDeps {
  fetchState: (target: {
    prNumber: number;
    repository: string;
    cwd: string;
  }) => Promise<PrDecisionSnapshot>;
  /** In-app approval records (task 1742); omitted = the production read. */
  hasAppApproval?: AppApprovalReader;
  /** Whether plan auto-approve stands in for the person; omitted = the production read. */
  autoApprovesProtected?: (taskId: number) => Promise<boolean>;
}

const defaultPreMergeDeps: PreMergeDeps = {
  fetchState: async (target) => {
    // NOTE: imported lazily — this guard is loaded by many watcher tests that never reach a merge.
    const { fetchPrDecisionState } = await import('./auto-run/open-pr-files-cache-decision');
    return fetchPrDecisionState(target);
  },
};

/**
 * The last check before a merge is sent: an open PR that changes a protected
 * path needs a person's approval of its current head — on GitHub, or in the app
 * (task 1742) — with the PR read fresh from GitHub (not the inbox's 60-second
 * sync). Then the task/theme/stop guard and the
 * task's current `autoRunExcluded`. Fails closed on any read failure.
 *
 * @param target - The selected PR / 選定済みのPR
 * @param deps - Injectable GitHub read (tests) / テスト用注入
 * @returns ok with the head to match, or why the merge waits / 続行可否とhead
 */
export async function checkPreMergeDecision(
  target: PreMergeTarget,
  deps: PreMergeDeps = defaultPreMergeDeps,
): Promise<PreMergeVerdict> {
  let headSha: string;
  try {
    const state = await deps.fetchState(target);
    if (state.state !== 'OPEN' || !state.headSha) return { ok: false, reason: 'lookup_failed' };
    const { protectedFilesStillAwaiting, hasAppApproval } =
      await import('../supervision/decision-inbox-pr-approval');
    const read = deps.hasAppApproval ?? ((key) => hasAppApproval(prisma, key));
    // NOTE: 2026-12-05 user decision — auto-approve on stands in for the person.
    const { protectedAutoApproved } = await import('./auto-merge-protected-auto-approve');
    const files = await protectedFilesStillAwaiting(state, target, read);
    const auto = { ...target, files };
    if (files.length > 0 && !(await protectedAutoApproved(state, auto, deps.autoApprovesProtected)))
      return { ok: false, reason: 'awaiting_human_approval' };
    headSha = state.headSha;
  } catch {
    return { ok: false, reason: 'lookup_failed' };
  }
  // Read after the GitHub round trip, so an exclusion or stop set meanwhile still counts.
  if (!(await canContinueAutoMerge(target.taskId))) return { ok: false, reason: 'stopped' };
  try {
    const row = await prisma.task.findUnique({
      where: { id: target.taskId },
      select: { autoRunExcluded: true },
    });
    if (!row || row.autoRunExcluded) return { ok: false, reason: 'excluded' };
  } catch {
    return { ok: false, reason: 'lookup_failed' };
  }
  return { ok: true, headSha };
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
  // NOTE: Task 1666 — an enabled `idle` theme only has nothing selectable; no
  // person stopped it, so it passes (PR #1799 sat 16h). The idle-stop timer
  // writes enabled=false and is still withheld. Allow-list on purpose: a merge
  // is irreversible, so any other status stays refused.
  if (task.themeId != null && !opts.mergeLanded) {
    const run = await prisma.themeAutoRun.findFirst({
      where: { themeId: task.themeId },
      select: { enabled: true, status: true },
    });
    if (run && !(run.enabled && (run.status === 'running' || run.status === 'idle')))
      return `auto_run_off:${run.enabled ? run.status : 'disabled'}`;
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
  // Task 1732: the PR head is behind the verified work until the publication succeeds.
  return (await isPublishWaitOpen(prisma, taskId)) ? 'publish_outage_wait' : null;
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
