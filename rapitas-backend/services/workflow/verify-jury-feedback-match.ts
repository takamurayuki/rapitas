/**
 * verify-jury-feedback-match
 *
 * Finds the jury completion for a verify.md that differs from a judged version
 * only by the repair-feedback block the gate itself appended. Not responsible
 * for deciding what the caller does with the match (verify-fallback-jury-gate).
 *
 * Why: a FAIL on the HTTP save appends the feedback block to verify.md, which
 * changes its sha256. The verifier CLI's epilogue then found no completion for
 * the new sha and ran the whole jury again on the same diff and criteria; the
 * second FAIL counted as another repair round and blocked the task as
 * non-converging (1839, 2026-12-08 01:13–01:17).
 */
import { prisma } from '../../config';
import { findJuryGateCompletion, type JuryGateCompletion } from './verify-jury-completion';

const FEEDBACK_BLOCK_RE =
  /<!--\s*repair-feedback:start\s*-->[\s\S]*?<!--\s*repair-feedback:end\s*-->/gi;

/** Earlier verify.md versions to compare; one repair round writes at most two. */
const VERSION_SCAN_LIMIT = 5;

/**
 * The verifier's own text: the feedback block and the `---` separator that
 * mergeRepairFeedback puts before it are removed, surrounding space trimmed.
 *
 * @param content - verify.md content / verify.md の本文
 * @returns Content without the appended feedback / 差し戻し文を除いた本文
 */
export function verifierBody(content: string): string {
  return content
    .replace(FEEDBACK_BLOCK_RE, '')
    .trim()
    .replace(/\n-{3,}$/, '')
    .trim();
}

/**
 * The completion of an earlier verify.md version whose text equals the current
 * one once the appended feedback is removed, judged on the same diff and
 * criteria. Null when verify.md carries no feedback block. Never throws.
 *
 * @param taskId - Task id / タスクID
 * @param key - Current diff fingerprint and criteria revision / 現在の差分と条件の版
 * @returns Matching completion, or null / 一致する完了記録（無ければ null）
 */
export async function findCompletionBeforeFeedback(
  taskId: number,
  key: { diffFingerprint: string; criteriaRevision: string },
): Promise<JuryGateCompletion | null> {
  try {
    const current = await prisma.workflowFile.findFirst({
      where: { taskId, fileType: 'verify' },
      select: { content: true },
    });
    const content = current?.content ?? '';
    if (!content.match(FEEDBACK_BLOCK_RE)) return null;
    const body = verifierBody(content);
    const versions = await prisma.workflowFileVersion.findMany({
      where: { taskId, fileType: 'verify' },
      orderBy: { id: 'desc' },
      take: VERSION_SCAN_LIMIT,
      select: { content: true, sha256: true },
    });
    for (const v of versions) {
      if (!v.sha256 || verifierBody(v.content ?? '') !== body) continue;
      const done = await findJuryGateCompletion(taskId, { ...key, verifySha256: v.sha256 });
      if (done) return done;
    }
    return null;
  } catch {
    return null;
  }
}
