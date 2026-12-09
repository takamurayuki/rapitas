/**
 * settle-closed-pr
 *
 * Takes a PR that GitHub reports merged or closed out of the auto-merge candidate list on the
 * first sighting, after the task's own records (completion or close mark, notification) exist.
 * NOT responsible for detecting the state (run-candidate.ts) or for non-candidate recovery.
 */
import { prisma } from '../../../config/database';
import { createLogger } from '../../../config/logger';
import { buildNotificationI18n } from '../../communication/notification-i18n';
import { completeTaskRow } from '../auto-merge-completion';
import { readHoldStatus } from '../auto-merge-steps/hold-status';
import { forgetRecoveryMiss } from './recovery-memo';
import { invalidateOriginFetch } from '../../scheduling/origin-fetch/origin-fetch-owner';
import type { Candidate } from '../auto-merge-candidates';

const log = createLogger('workflow:auto-merge-settle');

/** The records one settle writes together with the PR row. */
export interface SettleRecords {
  /** WorkflowTransition cause, or null for no transition. */
  cause: string | null;
  reason: string;
  /** Status the transition carries (read before the transaction). */
  status: string;
  /** Notification, or null when nobody needs to look. */
  notice: { type: string; title: string; message: string } | null;
}

/** Injectable side effects (tests). Every one may throw; a throw keeps the PR a candidate. */
export interface SettleDeps {
  /**
   * ONE transaction: claim the PR row (open → state), write the transition and the notification.
   * Returns false when the row was no longer open (another settle already did it): nothing is written.
   * Any failure rolls the row claim back too, so the next tick repeats the whole settle.
   */
  commit: (c: Candidate, state: 'merged' | 'closed', rec: SettleRecords) => Promise<boolean>;
  /** Complete the held task (conditional, idempotent); false when stopped, unconfirmed or already done. */
  completeTask: (taskId: number) => Promise<boolean>;
  /** The task's current workflowStatus. */
  readStatus: (taskId: number) => Promise<string>;
}

const NOTIFY_COOLDOWN_MS = 4 * 60 * 60 * 1000; // same window as auto-merge-notify

async function commitInDb(
  c: Candidate,
  state: 'merged' | 'closed',
  rec: SettleRecords,
): Promise<boolean> {
  // NOTE: Keyed by integrationId + prNumber, NOT linkedTaskId — a candidate selected through
  // githubPrId has a row whose linkedTaskId differs, and would otherwise stay a candidate forever.
  return prisma.$transaction(async (tx) => {
    const claimed = await tx.gitHubPullRequest.updateMany({
      where: { integrationId: c.integrationId, prNumber: c.prNumber, state: 'open' },
      data: { state, lastSyncedAt: new Date() },
    });
    if (claimed.count === 0) return false;
    if (rec.cause) {
      await tx.workflowTransition.create({
        data: {
          taskId: c.taskId,
          fromStatus: rec.status,
          toStatus: rec.status,
          actor: 'system',
          cause: rec.cause,
          phase: 'verify',
          metadata: JSON.stringify({ reason: rec.reason }),
          invariantViolation: false,
        },
      });
    }
    if (rec.notice) {
      const link = `/tasks/${c.taskId}`;
      const recent = await tx.notification.findFirst({
        where: {
          type: rec.notice.type,
          link,
          createdAt: { gte: new Date(Date.now() - NOTIFY_COOLDOWN_MS) },
        },
      });
      if (!recent) {
        await tx.notification.create({
          data: {
            type: rec.notice.type,
            title: rec.notice.title,
            message: rec.notice.message,
            link,
            metadata: JSON.stringify({
              taskId: c.taskId,
              i18n: buildNotificationI18n(rec.notice.type, { message: rec.notice.message }),
            }),
          },
        });
      }
    }
    return true;
  });
}

/** Decide what a merged PR needs: completion (only with a known matching base) or a human look. */
async function mergedRecords(
  c: Candidate,
  d: SettleDeps,
  baseRef: string | undefined,
): Promise<SettleRecords> {
  // Fail closed: an unknown base is not a matching base.
  const baseMatches = !!baseRef && !!c.baseBranch && baseRef === c.baseBranch;
  if (c.mode === 'merge' && baseMatches) {
    await d.completeTask(c.taskId); // false on a retry: it is already completed, the record still follows
    const status = await d.readStatus(c.taskId);
    if (status === 'completed') {
      return {
        cause: 'auto_merged',
        reason: `PR #${c.prNumber} was merged outside the watcher`,
        status,
        notice: {
          type: 'auto_merge_success',
          title: '自動マージ完了',
          message: `PR #${c.prNumber} は GitHub 上でマージ済みのため、タスクを完了にしました。`,
        },
      };
    }
  }
  const status = await d.readStatus(c.taskId);
  if (status === 'completed') return { cause: null, reason: '', status, notice: null };
  // pr mode, another base, a stop or an unconfirmed verifier: a person must look.
  return {
    cause: null,
    reason: '',
    status,
    notice: {
      type: 'auto_merge_failed',
      title: '自動マージ候補のPRがマージ済み',
      message: `PR #${c.prNumber} は GitHub 上でマージ済みです。タスクの完了状態を確認してください。`,
    },
  };
}

/**
 * Settle a candidate whose PR is no longer open: completion first (conditional, idempotent), then
 * ONE transaction for the PR row, the transition and the notification, so a failure anywhere leaves
 * the PR a candidate and a concurrent settle writes the records only once.
 *
 * @param c - The candidate. / 候補
 * @param state - merged or closed, as GitHub reports it. / GitHub の状態
 * @param deps - Side effects (tests). / 依存
 * @param baseRef - Base branch GitHub reports for the PR, when known. / GitHub の base
 * @returns True when the PR is settled (by this call or an earlier one). / 済みなら true
 */
export async function settleTerminalPr(
  c: Candidate,
  state: 'merged' | 'closed',
  deps: Partial<SettleDeps> = {},
  baseRef?: string,
): Promise<boolean> {
  const d: SettleDeps = {
    commit: commitInDb,
    completeTask: completeTaskRow,
    readStatus: readHoldStatus,
    ...deps,
  };
  try {
    const rec: SettleRecords =
      state === 'merged'
        ? await mergedRecords(c, d, baseRef)
        : {
            cause: 'auto_merge_pr_closed',
            reason: `PR #${c.prNumber} was closed without merging`,
            status: await d.readStatus(c.taskId),
            notice: {
              type: 'auto_merge_failed',
              title: '自動マージ候補のPRが閉じられました',
              message: `PR #${c.prNumber} はマージされずに閉じられました。自動マージの対象から外しました。`,
            },
          };
    await d.commit(c, state, rec); // false = already settled elsewhere; the candidate is gone either way
  } catch (err) {
    log.warn(
      { err, taskId: c.taskId, prNumber: c.prNumber },
      '[auto-merge] terminal PR settle failed — stays a candidate',
    );
    return false;
  }
  if (state === 'merged') {
    forgetRecoveryMiss(c.taskId, c.prNumber, c.repository);
    invalidateOriginFetch();
  }
  log.info({ taskId: c.taskId, prNumber: c.prNumber, state }, '[auto-merge] PR settled');
  return true;
}
