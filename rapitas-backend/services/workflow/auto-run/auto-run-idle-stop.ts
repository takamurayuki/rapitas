/**
 * auto-run-idle-stop
 *
 * Reads and judges what an armed idle theme should do: resume, wait, hold for
 * an unanswered question, or stop (task 1991). Not responsible for any write —
 * see auto-run-idle-themes.ts.
 */
import type { PrismaClient } from '../../../generated/prisma-postgres';
import { createLogger } from '../../../config/logger';
import { eligibleTopLevelTodoWhere } from './auto-run-eligibility';

const log = createLogger('theme-auto-run-scheduler');

/** A finished task can keep a stale 'awaiting_question'; it must not hold the theme. */
const FINISHED_TASK_STATUSES = ['done', 'completed', 'cancelled', 'failed', 'archived'];

/** Written when a person settles a review hold (mirrors unresolved-review-findings' RESOLVED_CAUSE). */
const REVIEW_HOLD_RESOLVED_CAUSE = 'adversarial_review_hold_resolved';

/** Consecutive unreadable passes before the failure is worth a warning. */
const WARN_AFTER_FAILURES = 3;

// Memory only on purpose: losing the streak on restart merely delays one warning.
const failureStreaks = new Map<number, number>();

/** What the idle side should do with a theme this pass. */
export type IdleVerdict =
  | { action: 'resume'; todo: number }
  | { action: 'wait' | 'hold' | 'stop' | 'unreadable' };

async function readVerdict(
  prisma: PrismaClient,
  themeId: number,
  idleSince: Date,
  expired: boolean,
): Promise<IdleVerdict> {
  const countEligible = () => prisma.task.count({ where: eligibleTopLevelTodoWhere(themeId) });

  if (!expired) {
    // Only an answer newer than idleSince counts: a resume clears idleSince, so
    // one answer can never resume the theme twice (no idle/running flap).
    // NOTE: A resolved review hold is human input too — accepting one sends the task back to
    // repair, and waiting for an answer alone left that repair unpicked until expiry (2338).
    const answered = await prisma.workflowTransition.findFirst({
      where: {
        createdAt: { gt: idleSince },
        task: { themeId },
        OR: [
          { fromStatus: 'awaiting_question', toStatus: { not: 'awaiting_question' } },
          { cause: REVIEW_HOLD_RESOLVED_CAUSE },
        ],
      },
      select: { id: true },
    });
    if (!answered) return { action: 'wait' };
    const todo = await countEligible();
    return todo > 0 ? { action: 'resume', todo } : { action: 'wait' };
  }

  // NOTE: Awaiting MUST be read before eligible, one after the other. An answer
  // moves a task from the first set to the second; the reverse order (or
  // Promise.all) could see it in neither and stop the theme.
  // Subtasks and autoRunExcluded tasks count too: they still wait for a person.
  const awaiting = await prisma.task.count({
    where: {
      themeId,
      workflowStatus: 'awaiting_question',
      status: { notIn: FINISHED_TASK_STATUSES },
    },
  });
  const todo = await countEligible();
  if (todo > 0) return { action: 'resume', todo };
  return { action: awaiting > 0 ? 'hold' : 'stop' };
}

/**
 * Judge an armed idle theme. A failed read is never treated as zero: it yields
 * 'unreadable' so the next pass reads again instead of stopping.
 *
 * @param prisma - Prisma client / Prismaクライアント
 * @param themeId - Idle theme / 対象テーマID
 * @param idleSince - When the theme went idle / アイドル開始時刻
 * @param expired - Whether the idle countdown has run out / 期限切れか
 * @returns The action to take this pass / この回の動き
 */
export async function judgeIdleTheme(
  prisma: PrismaClient,
  themeId: number,
  idleSince: Date | string,
  expired: boolean,
): Promise<IdleVerdict> {
  try {
    const verdict = await readVerdict(prisma, themeId, new Date(idleSince), expired);
    failureStreaks.delete(themeId);
    return verdict;
  } catch (err) {
    const streak = (failureStreaks.get(themeId) ?? 0) + 1;
    failureStreaks.set(themeId, streak);
    if (streak === WARN_AFTER_FAILURES) {
      log.warn({ err, themeId, streak }, '[ThemeAutoRunScheduler] idle judgement keeps failing');
    }
    return { action: 'unreadable' };
  }
}
