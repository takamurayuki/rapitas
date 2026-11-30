/**
 * Late-fail verify state
 *
 * Whether a failing verify.md that arrived after the passing one is still
 * unresolved. Read from transitions so a restart cannot lose the hold. Not
 * responsible for admitting such a report.
 */
import { prisma } from '../../../config/database';

/** Transition cause of an admitted late failure. */
export const LATE_FAIL_VERIFY_CAUSE = 'late_fail_verify_admitted';
/** A later passing review is the only thing that releases the hold. */
const RELEASE_CAUSE = 'verify_review_admitted';

/**
 * Whether the newest admitted late failure has no strictly newer passing review.
 *
 * @param taskId - Task to check / 対象タスクID
 * @param db - Database client (default: the shared one) / DBクライアント
 * @returns True while merge and completion must be withheld / マージと完了を止めるべき間 true
 * @throws When the transition log cannot be read; callers must withhold / 読めない場合（呼び出し元は停止側）
 */
export async function hasUnresolvedLateFailVerify(
  taskId: number,
  db: Pick<typeof prisma, 'workflowTransition'> = prisma,
): Promise<boolean> {
  const latest = (cause: string) =>
    db.workflowTransition.findFirst({
      where: { taskId, cause },
      orderBy: { createdAt: 'desc' },
      select: { cause: true, createdAt: true },
    });
  const failed = await latest(LATE_FAIL_VERIFY_CAUSE);
  if (failed?.cause !== LATE_FAIL_VERIFY_CAUSE) return false;
  const passed = await latest(RELEASE_CAUSE);
  return (
    passed?.cause !== RELEASE_CAUSE || passed.createdAt.getTime() <= failed.createdAt.getTime()
  );
}
