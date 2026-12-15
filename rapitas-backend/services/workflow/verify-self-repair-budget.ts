/**
 * verify-self-repair-budget
 *
 * Handles verify-self-repair's repair-budget judgement (remaining attempts,
 * non-convergence cutoff). Not responsible for DB writes to Task/verify.md or
 * recording transitions — the caller (verify-self-repair.ts) mutates state
 * based on the verdicts returned here.
 */
import { prisma } from '../../config/database';
import { createLogger } from '../../config/logger';
import {
  parseAcceptanceCriteria,
  detectNonConvergence,
  identifyIndictedCriteria,
  resolveNonConvergenceThreshold,
  type ConvergenceVerdict,
} from './verify-convergence';
import { DEFAULT_VERIFY_REPAIR_LIMIT } from './blocked-task-policy';
import { detectRepeatedEvidence, extractRepeatKey } from './verify-repeat-evidence';
import { detectRepeatedReason, normalizeRepairReason } from './verify-repeat-reason';
import { compareUnresolvedIssues, extractUnresolvedIssues } from './verify-unresolved-issues';
import { notDelegatedActivity, notDelegatedTransition } from './delegated-answer-marker';

const log = createLogger('workflow:verify-self-repair');

/** WorkflowTransition.cause used to count + identify repair bounces. */
export const REPAIR_CAUSE = 'verify_repair';

/**
 * Resolve the max verify->implement repair cycles: UserSettings.verifyRepairLimit
 * when set (UI-configurable), else the env/default. Read via cast — the column is
 * pending Prisma client regen until the next restart.
 *
 * @returns Max repair cycles / 最大修復サイクル数
 */
export async function resolveMaxRepairs(): Promise<number> {
  const s = (await prisma.userSettings.findFirst().catch(() => null)) as {
    verifyRepairLimit?: number | null;
  } | null;
  const v = s?.verifyRepairLimit;
  return typeof v === 'number' && v >= 0 ? v : DEFAULT_VERIFY_REPAIR_LIMIT;
}

/**
 * Start of the current repair window (most recent wipe): a manual retry,
 * REPLACING acceptance criteria, a question being resolved, or a plan being
 * regenerated after being deemed invalid — old reasons cite state (criterion
 * numbers, plan sections) that a wipe repoints or invalidates (task 672
 * tripped the cutoff on two pre-correction reasons after criteria were
 * corrected mid-flight; task 832 found the same persisted-count problem for
 * `question_resolved` / `plan_invalid_replan`, #827 #830). Whichever boundary
 * is most recent wins.
 *
 * @param taskId - Task id / タスクID
 * @returns Window start, or null when never wiped. / 窓の起点、無ければ null
 */
export async function resolveRepairWindowStart(taskId: number): Promise<Date | null> {
  const [activityRow, transitionRow] = await Promise.all([
    prisma.activityLog
      .findFirst({
        // NOTE: A delegated answer of ラピ (task 1746) is not new work, so its
        // criteria change and its question_resolved never open a new window.
        where: {
          taskId,
          action: { in: ['task_retried', 'acceptance_criteria_changed'] },
          AND: [notDelegatedActivity],
        },
        orderBy: { createdAt: 'desc' },
        select: { createdAt: true },
      })
      .catch(() => null),
    prisma.workflowTransition
      .findFirst({
        where: {
          taskId,
          cause: { in: ['question_resolved', 'plan_invalid_replan'] },
          AND: [notDelegatedTransition],
        },
        orderBy: { createdAt: 'desc' },
        select: { createdAt: true },
      })
      .catch(() => null),
  ]);
  const candidates = [activityRow?.createdAt, transitionRow?.createdAt].filter(
    (d): d is Date => d instanceof Date,
  );
  if (candidates.length === 0) return null;
  return candidates.reduce((latest, d) => (d > latest ? d : latest));
}

/**
 * Count how many verify→implement repair bounces this task has already had.
 * @param taskId - Task id / タスクID
 * @returns Prior repair count / これまでの修復回数
 */
export async function countPriorRepairs(taskId: number): Promise<number> {
  // Reset the budget on each manual retry: count only bounces SINCE the most
  // recent `task_retried`. Without this, a retried blocked task whose worktree
  // was cleaned re-verifies an empty tree, finds the OLD budget exhausted, and
  // re-blocks instead of bouncing — the implementation is never redone.
  const windowStart = await resolveRepairWindowStart(taskId);
  return prisma.workflowTransition
    .count({
      where: {
        taskId,
        cause: REPAIR_CAUSE,
        ...(windowStart ? { createdAt: { gt: windowStart } } : {}),
      },
    })
    .catch((err) => {
      // FAIL CLOSED: a count error must NOT read as "0 prior repairs" (that
      // would reset the budget and bounce forever). MAX_SAFE_INTEGER makes
      // `prior >= max` true for any configured max, so the caller blocks.
      log.warn(
        { err, taskId },
        '[verify-repair] Failed to count prior repairs — treating budget as exhausted',
      );
      return Number.MAX_SAFE_INTEGER;
    });
}

/**
 * Count how many verify→implement repair bounces this task has EVER had,
 * ignoring window resets (task 946). Unlike {@link countPriorRepairs}, this
 * does not filter by `resolveRepairWindowStart` — it is the safety net that
 * detects the windowed budget being reset repeatedly (via `question_resolved`
 * etc.) and repairs accumulating across windows without ever tripping a
 * single window's limit (task 907: 18 bounces across 3 windows of 7/3/8).
 *
 * @param taskId - Task id / タスクID
 * @returns Total repair count across all windows / 全窓を通じた修復回数の合計
 */
export async function countLifetimeRepairs(taskId: number): Promise<number> {
  return prisma.workflowTransition
    .count({ where: { taskId, cause: REPAIR_CAUSE } })
    .catch((err) => {
      // FAIL CLOSED — same rationale as countPriorRepairs: a count error must
      // not silently disable the lifetime safety net.
      log.warn(
        { err, taskId },
        '[verify-repair] Failed to count lifetime repairs — treating budget as exhausted',
      );
      return Number.MAX_SAFE_INTEGER;
    });
}

/**
 * Detect a non-converging repair loop (task 619): threshold+ (default 3) flags on one criterion
 * without a shrinking indicted set, across current + prior reasons (same window as countPriorRepairs) = cutoff.
 * A second, criterion-free signal (verify-repeat-evidence.ts) fires when the
 * validator's quoted evidence («…») is identical threshold+ times — the
 * verifier keeps writing the same ❌ / ⚠️ row and the implementer keeps
 * being bounced for it (task 914: 16 rounds on one plan item whose test file
 * cannot exist on Windows).
 * A fourth signal (verify-repeat-reason.ts, task 1797) fires when the whole
 * reason, per-run values aside, comes back several times in a row. It only adds
 * a stop: the other three verdicts are unchanged.
 * FAIL OPEN — unlike countPriorRepairs' fail-closed budget, an unidentifiable
 * reason / missing criteria / DB error must never stop a progressing task.
 *
 * @param taskId - Task id / タスクID
 * @param currentReason - The reason about to trigger this bounce / 今回の差し戻し理由
 * @returns Cutoff verdict / 収束判定
 */
export async function detectRepairNonConvergence(
  taskId: number,
  currentReason: string,
  currentVerifyContent?: string,
): Promise<ConvergenceVerdict> {
  try {
    const task = await prisma.task.findUnique({
      where: { id: taskId },
      select: { acceptanceCriteria: true },
    });
    const criteria = parseAcceptanceCriteria(task?.acceptanceCriteria ?? null);
    const threshold = resolveNonConvergenceThreshold();
    // Short-circuit BEFORE any transition query when no signal can fire: no
    // criteria, no quoted evidence, no verify.md to compare 残課題 from, and an empty reason.
    if (
      normalizeRepairReason(currentReason) === null &&
      criteria.length === 0 &&
      extractRepeatKey(currentReason) === null &&
      !(currentVerifyContent && extractUnresolvedIssues(currentVerifyContent).length > 0)
    )
      return { cutoff: false };

    // Share the same window boundary as countPriorRepairs (task 832) — a manual
    // retry, a criteria replacement, a question resolution, or a plan
    // regeneration all grant a fresh slate, since reasons recorded before the
    // wipe cite state (criterion numbers, plan sections) the wipe repoints.
    const windowStart = await resolveRepairWindowStart(taskId);
    const rows = await prisma.workflowTransition.findMany({
      where: {
        taskId,
        cause: REPAIR_CAUSE,
        ...(windowStart ? { createdAt: { gt: windowStart } } : {}),
      },
      select: { metadata: true },
      // id breaks createdAt ties: the consecutive-run signal depends on the exact order.
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });

    const priorReasons: string[] = [];
    // One entry per row, so an unreadable row breaks a consecutive run instead of vanishing.
    const reasonSequence: (string | null)[] = [];
    let previousVerify: string | null = null;
    for (const row of rows as { metadata: string | null }[]) {
      // Malformed metadata rows are skipped (retro-evidence pattern), never thrown.
      let reason: string | null = null;
      try {
        const meta = JSON.parse(row.metadata ?? '{}') as {
          reason?: unknown;
          verifyContent?: unknown;
        };
        if (typeof meta.reason === 'string' && meta.reason) reason = meta.reason;
        previousVerify = typeof meta.verifyContent === 'string' ? meta.verifyContent : null;
      } catch {}
      reasonSequence.push(reason);
      if (reason !== null) priorReasons.push(reason);
    }
    const verdict = judgeAccumulatedSignals(taskId, {
      currentReason,
      priorReasons,
      criteria,
      threshold,
      previousVerify,
      currentVerifyContent,
    });
    const repeat = detectRepeatedReason(currentReason, reasonSequence);
    if (!repeat.cutoff) return verdict;
    return {
      ...verdict,
      cutoff: true,
      repeatedReason: repeat.repeatedReason,
      repeatedReasonCount: repeat.count,
    };
  } catch (err) {
    log.warn(
      { err, taskId },
      '[verify-repair] Non-convergence check failed — failing open (no cutoff)',
    );
    return { cutoff: false };
  }
}

/** The three older signals, in priority order: quoted evidence, 残課題, criterion. */
function judgeAccumulatedSignals(
  taskId: number,
  input: {
    currentReason: string;
    priorReasons: string[];
    criteria: string[];
    threshold: number;
    previousVerify: string | null;
    currentVerifyContent?: string;
  },
): ConvergenceVerdict {
  const { currentReason, priorReasons, criteria, threshold, previousVerify } = input;
  const repeated = detectRepeatedEvidence(currentReason, priorReasons, threshold);
  if (repeated.cutoff) {
    return { cutoff: true, repeatedEvidence: repeated.repeatedEvidence, count: repeated.count };
  }
  // Third signal: the 残課題 list itself is identical to the previous round's.
  // Evaluated after the two existing signals so their reasons keep priority.
  if (input.currentVerifyContent) {
    const unresolved = compareUnresolvedIssues(previousVerify, input.currentVerifyContent);
    if (unresolved.unchanged) {
      return { cutoff: true, unchangedUnresolved: unresolved.items, count: 2 };
    }
  }
  if (criteria.length === 0) return { cutoff: false };
  const verdict = detectNonConvergence(currentReason, priorReasons, criteria, threshold);

  // Make the fail-open audible: a no-cutoff verdict looks the same whether
  // a task is genuinely converging or the detector simply can't read the
  // criteria — task 666 burned ten bounces in the latter state unnoticed.
  if (!verdict.cutoff && priorReasons.length >= 2) {
    const everIdentified = [...priorReasons, currentReason].some(
      (r) => identifyIndictedCriteria(r, criteria).length > 0,
    );
    if (!everIdentified) {
      log.warn(
        { taskId, bounces: priorReasons.length + 1, criteria: criteria.length },
        '[verify-repair] Non-convergence detector matched NOTHING across the whole repair window — the cutoff cannot fire for this task',
      );
    }
  }
  return verdict;
}
