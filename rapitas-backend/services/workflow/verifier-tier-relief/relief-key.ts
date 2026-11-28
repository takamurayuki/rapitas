/**
 * relief-key
 *
 * Reads what a below-tier relief decision and its verdict record are keyed
 * on (task 1589): verify.md's sha256, the criteria revision, the task's
 * worktree and the worktree's current diff fingerprint — and tells a worktree
 * that is GONE (post-merge cleanup) apart from one whose diff could not be
 * read. Also answers "did the jury pass exactly this key". Not responsible for
 * judging relief (relief-gate.ts).
 */
import { existsSync } from 'fs';
import type { JuryGateCompletion } from '../verify-jury-completion';

/** The identity of the artifact + diff a verdict is about. */
export interface ReliefKey {
  verifySha256: string | null;
  criteriaRevision: string | null;
  worktreePath: string | null;
  /** True only when there is no worktree on record or its directory no longer exists. */
  worktreeGone: boolean;
  /** Null when the worktree is gone OR its diff could not be read (not the same thing). */
  diffFingerprint: string | null;
}

async function db() {
  return (await import('../../../config/database')).prisma;
}

/**
 * verify.md sha256 + criteria revision only (no git access).
 *
 * @param taskId - Task / タスクID
 * @returns The artifact part of the key / 成果物の鍵
 */
export async function readArtifactKey(
  taskId: number,
): Promise<Pick<ReliefKey, 'verifySha256' | 'criteriaRevision'>> {
  const [{ readVerifySha256 }, { readCriteriaRevision }] = await Promise.all([
    import('../verify-jury-completion'),
    import('../../task/task-criteria-revision'),
  ]);
  return {
    verifySha256: await readVerifySha256(taskId),
    criteriaRevision: await readCriteriaRevision(await db(), taskId),
  };
}

/**
 * The full key. Throws when the session record cannot be read (callers treat
 * that as "not relieved" / "not recorded").
 *
 * @param taskId - Task / タスクID
 * @returns The key / 鍵
 */
export async function readReliefKey(taskId: number): Promise<ReliefKey> {
  const artifact = await readArtifactKey(taskId);
  const prisma = await db();
  const session = await prisma.agentSession.findFirst({
    where: { config: { taskId }, worktreePath: { not: null } },
    orderBy: { createdAt: 'desc' },
    select: { worktreePath: true },
  });
  const worktreePath = session?.worktreePath ?? null;
  // NOTE: Only a missing directory means "gone". currentDiffFingerprint also
  // returns null on an empty diff or a git error, and a worktree that still
  // exists can still change — that must never fall back to an old relief
  // (verify R1, 2026-11-28).
  const worktreeGone = !worktreePath || !existsSync(worktreePath);
  let diffFingerprint: string | null = null;
  if (!worktreeGone && worktreePath) {
    const { currentDiffFingerprint } =
      await import('../../agents/verification/review-diff-fingerprint');
    diffFingerprint = await currentDiffFingerprint(taskId, worktreePath);
  }
  return { ...artifact, worktreePath, worktreeGone, diffFingerprint };
}

/**
 * The jury completion record for exactly this key, or null when any part of
 * the key is unknown or nothing matches.
 *
 * @param taskId - Task / タスクID
 * @param key - The key / 鍵
 * @returns The matching completion record / 一致する完了記録
 */
export async function completionFor(
  taskId: number,
  key: Pick<ReliefKey, 'verifySha256' | 'criteriaRevision' | 'diffFingerprint'>,
): Promise<JuryGateCompletion | null> {
  if (!key.verifySha256 || !key.criteriaRevision || !key.diffFingerprint) return null;
  const { findJuryGateCompletion } = await import('../verify-jury-completion');
  return findJuryGateCompletion(taskId, {
    verifySha256: key.verifySha256,
    diffFingerprint: key.diffFingerprint,
    criteriaRevision: key.criteriaRevision,
  });
}

/**
 * Whether a completion record is the explicit jury pass that counts as a
 * pass for the tier comparison (same rule for eligible and relieved verdicts).
 *
 * @param c - Completion record / 完了記録
 * @returns True for outcome passed + verdict pass + a jury run / 合格として数えるか
 */
export function isJuryPass(c: JuryGateCompletion | null): boolean {
  return !!c && c.outcome === 'passed' && c.verdict === 'pass' && c.juryRunId != null;
}
