/**
 * auto-merge-task-guard
 *
 * Recheck durable task/theme state and the persisted stop intent at each
 * asynchronous publication boundary of the auto-merge watcher, and — right
 * before a merge is sent — whether the PR still waits on a person (task 1537).
 * Not responsible for candidate discovery or the merge itself.
 */
import { prisma } from '../../config/database';
import { isLatestExecutionCancelled } from './publication-cancellation-guard';
import type { PrDecisionSnapshot } from './auto-run/open-pr-files-cache-decision';
import { hasUnresolvedLateFailVerify } from './late-fail-verify/state';

/**
 * Whether the watcher may still merge / complete this task right now.
 *
 * Fails CLOSED on any DB error: a merge is irreversible, so an unreadable
 * state must not be read as permission.
 *
 * @param taskId - Candidate task. / 対象タスクID
 * @param opts.mergeLanded - The PR is already merged; only a stop withholds the completion. / マージ済み
 * @returns True when the merge/completion may proceed. / 続行してよい場合 true
 */
export async function canContinueAutoMerge(
  taskId: number,
  opts: { mergeLanded?: boolean } = {},
): Promise<boolean> {
  try {
    const task = await prisma.task.findUnique({
      where: { id: taskId },
      select: { status: true, themeId: true },
    });
    if (!task || !['in-progress', 'in_progress', 'done', 'completed'].includes(task.status))
      return false;
    // NOTE: The auto-run toggle governs what the watcher STARTS (a merge). A
    // merge someone already made is a fact; a task run by hand while auto-run
    // was off stayed at verify_done after its PR merged (trial #1499).
    if (task.themeId != null && !opts.mergeLanded) {
      const run = await prisma.themeAutoRun.findFirst({
        where: { themeId: task.themeId },
        select: { enabled: true, status: true },
      });
      if (run && (!run.enabled || run.status !== 'running')) return false;
    }
    // A stop can land while the task row still reads in-progress (stop-task-agents
    // cancels the EXECUTION; task.status is not always flipped). Only the LATEST
    // execution counts, so a task stopped once and legitimately re-run is not
    // blocked forever by that history (task 895).
    if (await isLatestExecutionCancelled(taskId)) return false;
    // NOTE: Task 1599 — a CI-repair fix is pushed BEFORE the verifier now, so CI can
    // go green while the verify save's quality gate / adversarial review still runs.
    // Read after the stop check so its findFirst calls stay first (existing tests).
    if (
      !opts.mergeLanded &&
      ['in-progress', 'in_progress'].includes(task.status) &&
      (await isCiRepairVerifyUnsettled(taskId))
    ) {
      return false;
    }
    // Task 1663: also for a landed merge — a failed verification is not completion.
    return !(await hasUnresolvedLateFailVerify(taskId));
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
 * path needs a person's approval on its current head, read fresh from GitHub
 * (not the inbox's 60-second sync). Then the task/theme/stop guard and the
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
    const { protectedFilesAwaitingDecision } =
      await import('../supervision/decision-inbox-pr-state');
    if (protectedFilesAwaitingDecision(state).length > 0)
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
 * In a CI-repair round, whether the latest verification has not yet reached
 * the merge hold: no hold newer than the newest `ci_repair`, or a verify save
 * newer than the newest hold. Read from transitions so a restart cannot lose it.
 *
 * @param taskId - Candidate task / 対象タスクID
 * @returns True when the merge must wait / マージを待つべきなら true
 * @throws When the transition log cannot be read (the caller fails closed) / 読めない場合
 */
async function isCiRepairVerifyUnsettled(taskId: number): Promise<boolean> {
  const latest = (cause: string) =>
    prisma.workflowTransition.findFirst({
      where: { taskId, cause },
      orderBy: { createdAt: 'desc' },
      select: { createdAt: true },
    });
  const repair = await latest('ci_repair');
  if (!repair) return false;
  const hold = await latest('verify_awaiting_required_merge');
  if (!hold || hold.createdAt.getTime() <= repair.createdAt.getTime()) return true;
  const save = await latest('file_saved:verify');
  return !!save && save.createdAt.getTime() > hold.createdAt.getTime();
}
