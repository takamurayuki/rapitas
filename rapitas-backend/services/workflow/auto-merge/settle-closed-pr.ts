/**
 * settle-closed-pr
 *
 * Takes a PR that GitHub reports merged or closed out of the auto-merge candidate list
 * on the first sighting, instead of waiting for the 6-hour state reconciler.
 * NOT responsible for completing a merged task — recoverMergedTasks does that from
 * GitHub's own MERGED verdict on the next tick.
 */
import { prisma } from '../../../config/database';
import { createLogger } from '../../../config/logger';
import { notify as defaultNotify } from '../auto-merge-notify';
import { forgetRecoveryMiss } from './recovery-memo';
import { invalidateOriginFetch } from '../../scheduling/origin-fetch/origin-fetch-owner';
import type { Candidate } from '../auto-merge-candidates';

const log = createLogger('workflow:auto-merge-settle');

/** Injectable side effects (tests). */
export interface SettleDeps {
  /** Move the PR row off 'open'; scoped by integration so other repos' same number is untouched. */
  syncRow: (integrationId: number, prNumber: number, state: 'merged' | 'closed') => Promise<void>;
  /** Record a terminal outcome for the task. */
  mark: (taskId: number, cause: string, reason: string) => Promise<void>;
  /** Send a notification. */
  notify: typeof defaultNotify;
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

/**
 * Settle a candidate whose PR is no longer open.
 *
 * @param c - The candidate. / 候補
 * @param state - merged or closed, as GitHub reports it. / GitHub の状態
 * @param deps - Side effects; `mark` is required (the watcher's own). / 依存
 * @returns True when the local row was synced (the candidate is gone). / 行を同期できたら true
 */
export async function settleTerminalPr(
  c: Candidate,
  state: 'merged' | 'closed',
  deps: Partial<SettleDeps> & Pick<SettleDeps, 'mark'>,
): Promise<boolean> {
  const d: SettleDeps = { syncRow: syncRowInDb, notify: defaultNotify, ...deps };
  try {
    await d.syncRow(c.integrationId, c.prNumber, state);
  } catch (err) {
    // Not synced: the PR stays a candidate and the next tick retries; no half-done record.
    log.warn(
      { err, taskId: c.taskId, prNumber: c.prNumber },
      '[auto-merge] terminal PR sync failed',
    );
    return false;
  }
  if (state === 'merged') {
    forgetRecoveryMiss(c.taskId, c.prNumber);
    invalidateOriginFetch();
    log.info(
      { taskId: c.taskId, prNumber: c.prNumber },
      '[auto-merge] PR already merged on GitHub — candidate dropped',
    );
    if (c.mode === 'pr') {
      // pr mode completes on green, never through recoverMergedTasks — a person must look.
      await d
        .notify({
          taskId: c.taskId,
          type: 'auto_merge_failed',
          title: '自動マージ候補のPRがマージ済み',
          message: `PR #${c.prNumber} は GitHub 上でマージ済みです。タスクの完了状態を確認してください。`,
        })
        .catch(() => {});
    }
    return true;
  }
  await d
    .mark(c.taskId, 'auto_merge_pr_closed', `PR #${c.prNumber} was closed without merging`)
    .catch(() => {});
  await d
    .notify({
      taskId: c.taskId,
      type: 'auto_merge_failed',
      title: '自動マージ候補のPRが閉じられました',
      message: `PR #${c.prNumber} はマージされずに閉じられました。自動マージの対象から外しました。`,
    })
    .catch(() => {});
  return true;
}
