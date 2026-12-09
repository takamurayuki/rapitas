/**
 * settle-closed-pr
 *
 * Takes a PR that GitHub reports merged or closed out of the auto-merge candidate list on the
 * first sighting, after the task's own records (completion or close mark, notification) exist.
 * NOT responsible for detecting the state (run-candidate.ts) or for non-candidate recovery.
 */
import { prisma } from '../../../config/database';
import { createLogger } from '../../../config/logger';
import { notify as defaultNotify } from '../auto-merge-notify';
import { completeTaskRow } from '../auto-merge-completion';
import { readHoldStatus } from '../auto-merge-steps/hold-status';
import { recordTransition } from '../transition-recorder';
import { forgetRecoveryMiss } from './recovery-memo';
import { invalidateOriginFetch } from '../../scheduling/origin-fetch/origin-fetch-owner';
import type { Candidate } from '../auto-merge-candidates';

const log = createLogger('workflow:auto-merge-settle');

/** Injectable side effects (tests). Every one may throw; a throw keeps the PR a candidate. */
export interface SettleDeps {
  /** Move the PR row off 'open'; scoped by integration so other repos' same number is untouched. */
  syncRow: (integrationId: number, prNumber: number, state: 'merged' | 'closed') => Promise<void>;
  /** Record a terminal outcome for the task (must throw on failure). */
  mark: (taskId: number, cause: string, reason: string) => Promise<void>;
  /** Send a notification (must throw on failure). */
  notify: typeof defaultNotify;
  /** Complete the held task (conditional, idempotent); false when stopped, unconfirmed or already done. */
  completeTask: (taskId: number) => Promise<boolean>;
  /** The task's current workflowStatus. */
  readStatus: (taskId: number) => Promise<string>;
}

async function syncRowInDb(
  integrationId: number,
  prNumber: number,
  state: 'merged' | 'closed',
): Promise<void> {
  // NOTE: Keyed by integrationId + prNumber, NOT linkedTaskId — a candidate selected through
  // githubPrId has a row whose linkedTaskId differs, and would otherwise stay a candidate forever.
  await prisma.gitHubPullRequest.updateMany({
    where: { integrationId, prNumber, state: 'open' },
    data: { state, lastSyncedAt: new Date() },
  });
}

/** Unlike the watcher's own mark, a failed write is NOT swallowed: the row sync must not follow it. */
async function markInDb(taskId: number, cause: string, reason: string): Promise<void> {
  const status = cause === 'auto_merged' ? 'completed' : await readHoldStatus(taskId);
  await recordTransition({
    taskId,
    fromStatus: status,
    toStatus: status,
    actor: 'system',
    cause,
    phase: 'verify',
    metadata: { reason },
  });
}

/** Records and notifications for a merged PR; throws on failure. */
async function settleMerged(c: Candidate, d: SettleDeps, baseRef: string | undefined) {
  const baseMatches = !baseRef || !c.baseBranch || baseRef === c.baseBranch;
  if (c.mode === 'merge' && baseMatches && (await d.completeTask(c.taskId))) {
    await d.mark(c.taskId, 'auto_merged', `PR #${c.prNumber} was merged outside the watcher`);
    await d.notify({
      taskId: c.taskId,
      type: 'auto_merge_success',
      title: '自動マージ完了',
      message: `PR #${c.prNumber} は GitHub 上でマージ済みのため、タスクを完了にしました。`,
    });
    return;
  }
  // Already completed by another path: nothing for a person to look at.
  if ((await d.readStatus(c.taskId)) === 'completed') return;
  // pr mode, a different base, a stop or an unconfirmed verifier: a person must look.
  await d.notify({
    taskId: c.taskId,
    type: 'auto_merge_failed',
    title: '自動マージ候補のPRがマージ済み',
    message: `PR #${c.prNumber} は GitHub 上でマージ済みです。タスクの完了状態を確認してください。`,
  });
}

/**
 * Settle a candidate whose PR is no longer open: task records first, the PR row last, so a
 * failure anywhere leaves the PR a candidate and the next tick repeats the whole thing.
 *
 * @param c - The candidate. / 候補
 * @param state - merged or closed, as GitHub reports it. / GitHub の状態
 * @param deps - Side effects (tests). / 依存
 * @param baseRef - Base branch GitHub reports for the PR, when known. / GitHub の base
 * @returns True when everything was recorded and the row synced. / 全て記録できたら true
 */
export async function settleTerminalPr(
  c: Candidate,
  state: 'merged' | 'closed',
  deps: Partial<SettleDeps> = {},
  baseRef?: string,
): Promise<boolean> {
  const d: SettleDeps = {
    syncRow: syncRowInDb,
    mark: markInDb,
    notify: defaultNotify,
    completeTask: completeTaskRow,
    readStatus: readHoldStatus,
    ...deps,
  };
  try {
    if (state === 'merged') {
      await settleMerged(c, d, baseRef);
    } else {
      await d.mark(
        c.taskId,
        'auto_merge_pr_closed',
        `PR #${c.prNumber} was closed without merging`,
      );
      await d.notify({
        taskId: c.taskId,
        type: 'auto_merge_failed',
        title: '自動マージ候補のPRが閉じられました',
        message: `PR #${c.prNumber} はマージされずに閉じられました。自動マージの対象から外しました。`,
      });
    }
    await d.syncRow(c.integrationId, c.prNumber, state);
  } catch (err) {
    log.warn(
      { err, taskId: c.taskId, prNumber: c.prNumber },
      '[auto-merge] terminal PR settle failed — stays a candidate',
    );
    return false;
  }
  if (state === 'merged') {
    forgetRecoveryMiss(c.taskId, c.prNumber);
    invalidateOriginFetch();
  }
  log.info({ taskId: c.taskId, prNumber: c.prNumber, state }, '[auto-merge] PR settled');
  return true;
}
