/**
 * base-update
 *
 * Brings the base into a PR branch that is BEHIND it, at most once per head SHA.
 * Not responsible for deciding when an update is wanted (auto-merge-ci-failure.ts for a red CI,
 * process-candidate.ts for a green PR of another repository).
 */
import { prisma } from '../../../config/database';
import { createLogger } from '../../../config/logger';
import type { Candidate } from '../auto-merge-candidates';
import { readHeadSha, readMergeState, updatePrBranch } from '../auto-merge-checks';
import { UPDATE_BRANCH_ATTEMPTED_CAUSE } from '../auto-merge-inherited-hold';
import { readHoldStatus } from '../auto-merge-steps/hold-status';
import { UPDATE_SPENDING_CAUSES } from '../ci-repair-round/no-diff-recovery/records';
import { recordTransition } from '../transition-recorder';

const log = createLogger('workflow:auto-merge-ci-failure');

/**
 * Read the headSha recorded in a transition's metadata JSON.
 *
 * @param metadata - Stored JSON / 保存された JSON
 * @returns The SHA, or null when absent / SHA。無ければ null
 */
export function parseHeadShaFromMetadata(metadata: string | null): string | null {
  if (!metadata) return null;
  try {
    const parsed = JSON.parse(metadata) as { headSha?: unknown };
    return typeof parsed.headSha === 'string' && parsed.headSha ? parsed.headSha : null;
  } catch {
    return null;
  }
}

/**
 * Whether an update-branch attempt was already recorded for this head SHA.
 * FAIL OPEN on a DB error (reads as "not attempted"): update-branch is
 * near-idempotent on GitHub's side, so a rare duplicate send during a DB
 * hiccup is harmless — unlike the repair budget, this is not a spend cap.
 */
async function hasAttemptedUpdateBranchFor(taskId: number, headSha: string): Promise<boolean> {
  const rows = await prisma.workflowTransition
    .findMany({
      // Task 1659: a no-diff recovery's update spends the same per-head attempt.
      where: { taskId, cause: { in: UPDATE_SPENDING_CAUSES } },
      select: { metadata: true },
    })
    .catch(() => []);
  return rows.some((r) => parseHeadShaFromMetadata(r.metadata) === headSha);
}

/**
 * When the PR is BEHIND its base, run `gh pr update-branch` and report handled.
 * The branch update triggers a fresh CI run, so the next tick re-evaluates with
 * base drift ruled out — the failure that burned both repair attempts on
 * task 537 / PR #339 without ever being an implementation defect. Attempted at
 * most once per head SHA (headSha `'unknown'` when unreadable, so a gh outage
 * cannot re-send every tick).
 *
 * @param c - The candidate / 候補
 * @returns True when an update was sent now; false when the branch is current or this head
 *   already had its attempt / 今回更新を送ったら true
 */
export async function updateBranchIfBehind(c: Candidate): Promise<boolean> {
  const ghState = await readMergeState(c.cwd, c.prNumber);
  if (ghState !== 'BEHIND') return false;

  const headSha = (await readHeadSha(c.cwd, c.prNumber)) ?? 'unknown';
  if (await hasAttemptedUpdateBranchFor(c.taskId, headSha)) return false;

  const ok = await updatePrBranch(c.cwd, c.prNumber);
  const status = await readHoldStatus(c.taskId);
  await recordTransition({
    taskId: c.taskId,
    fromStatus: status,
    toStatus: status,
    actor: 'system',
    cause: UPDATE_BRANCH_ATTEMPTED_CAUSE,
    phase: 'verify',
    metadata: { headSha, ok, prNumber: c.prNumber },
  });
  log.info(
    { taskId: c.taskId, prNumber: c.prNumber, headSha, ok },
    '[auto-merge] Branch was BEHIND its base — updated it, re-evaluating next tick',
  );
  return true;
}
