/**
 * auto-merge hold record
 *
 * Keeps why the watcher did not merge a CI-green PR: a warn line (the file log
 * drops info) and an `auto_merge_held` transition, once per task, reason and
 * head. Record only — nothing here feeds a merge decision, and nothing throws.
 */
import { prisma } from '../../../config/database';
import { createLogger } from '../../../config/logger';
import { AUTO_MERGE_HELD_CAUSE } from '../record-only-causes';
import { recordTransition } from '../transition-recorder';
import { readHoldStatus } from './hold-status';
import type { Candidate } from '../auto-merge-candidates';

const log = createLogger('workflow:auto-merge-watcher');

const UNKNOWN_HEAD = 'unknown';

/** The part of a candidate a hold record needs. */
export type HoldTarget = Pick<Candidate, 'taskId' | 'prNumber' | 'cwd'>;

// NOTE: auto-merge-checks is imported lazily here — many tests mock it with only
// the exports they use, and a static import would stop them from loading.
async function readHead(c: HoldTarget): Promise<string> {
  try {
    const { readHeadSha } = await import('../auto-merge-checks');
    return (await readHeadSha(c.cwd, c.prNumber)) ?? UNKNOWN_HEAD;
  } catch {
    return UNKNOWN_HEAD;
  }
}

function isSameHold(metadata: string | null, reason: string, headSha: string): boolean {
  try {
    const meta = JSON.parse(metadata ?? '{}') as { reason?: unknown; headSha?: unknown };
    return meta.reason === reason && meta.headSha === headSha;
  } catch {
    return false;
  }
}

/**
 * Record one hold, unless this task already has a record for the same reason on
 * the same head. A failed duplicate lookup records nothing; the next tick retries.
 *
 * @param c - Held candidate / 保留した候補
 * @param reason - Name of the check that held it / 止めた確認の名前
 * @param detail - What the check reported / 確認が返した詳細
 */
export async function recordAutoMergeHold(
  c: HoldTarget,
  reason: string,
  detail: string,
): Promise<void> {
  const { taskId, prNumber } = c;
  try {
    const headSha = await readHead(c);
    // Read from the DB, not memory: "once" has to survive a restart.
    const rows = await prisma.workflowTransition.findMany({
      where: { taskId, cause: AUTO_MERGE_HELD_CAUSE },
      select: { metadata: true },
    });
    if (rows.some((row) => isSameHold(row.metadata, reason, headSha))) return;
    log.warn({ taskId, prNumber, reason, detail, headSha }, '[auto-merge] CI-green PR held');
    const status = await readHoldStatus(taskId);
    await recordTransition({
      taskId,
      fromStatus: status,
      toStatus: status,
      actor: 'system',
      cause: AUTO_MERGE_HELD_CAUSE,
      phase: 'verify',
      metadata: { reason, detail, headSha, prNumber },
    });
  } catch (err) {
    log.warn({ err, taskId, prNumber, reason }, '[auto-merge] Could not record the hold');
  }
}

/**
 * Record a guard refusal, but only when the PR's CI is actually green — the
 * guard refuses before the watcher reads CI.
 *
 * @param c - Refused candidate / 拒否された候補
 * @param blocking - Check names that gate the merge / マージをゲートするチェック名
 * @param reason - The guard's reason code / ガードの理由コード
 */
export async function recordGuardRefusal(
  c: HoldTarget,
  blocking: Set<string>,
  reason: string,
): Promise<void> {
  try {
    const { readPrChecks, evaluateAutoMergeChecks, readMergeState } =
      await import('../auto-merge-checks');
    const checks = await readPrChecks(c.cwd, c.prNumber);
    if (checks === null) return;
    const { resolveGatingNames } = await import('../auto-merge/project-checks');
    const gating = await resolveGatingNames(c, checks, blocking);
    if (!gating) return;
    const state = evaluateAutoMergeChecks(checks, gating);
    // Same no-CI fallback as the watcher: `unknown` + CLEAN counts as green.
    const green =
      state === 'pass' ||
      (state === 'unknown' && (await readMergeState(c.cwd, c.prNumber)) === 'CLEAN');
    if (green) await recordAutoMergeHold(c, reason, 'canContinueAutoMerge refused');
  } catch (err) {
    log.warn({ err, taskId: c.taskId, reason }, '[auto-merge] Could not record the guard refusal');
  }
}
