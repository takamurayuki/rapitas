/**
 * ci-repair-round / round-state
 *
 * Reads the durable record of a CI-repair round from `WorkflowTransition`:
 * whether the task is in one, which head SHA failed, and what the
 * implementer-end publication recorded. Not responsible for publishing or for
 * the verifier's wording (see ci-repair-publish.ts / judge-section.ts).
 */
import { prisma } from '../../../config';

/** Cause written by ci-self-repair.ts when CI failure sends a task back to implement. */
export const CI_REPAIR_CAUSE = 'ci_repair';
/** Cause written by required-merge-hold.ts when a verified task waits for its merge. */
export const AWAITING_MERGE_CAUSE = 'verify_awaiting_required_merge';
/** The fix was committed and the PR branch now points at it. */
export const CI_REPAIR_FIX_PUSHED_CAUSE = 'ci_repair_fix_pushed';
/** The implementer changed nothing — the failing head is still the current head. */
export const CI_REPAIR_NO_DIFF_CAUSE = 'ci_repair_no_diff';
/** The fix could not be published; the verifier was not started. */
export const CI_REPAIR_PUBLISH_FAILED_CAUSE = 'ci_repair_publish_failed';

const PUBLISH_CAUSES = [
  CI_REPAIR_FIX_PUSHED_CAUSE,
  CI_REPAIR_NO_DIFF_CAUSE,
  CI_REPAIR_PUBLISH_FAILED_CAUSE,
] as const;

/** One transition row as read for the round. `metadata` is the stored JSON string. */
export interface RoundTransitionRow {
  cause: string;
  createdAt: Date;
  metadata: string | null;
}

/** What the implementer-end publication recorded for the current round. */
export interface PublishRecord {
  cause: (typeof PUBLISH_CAUSES)[number];
  pushedSha: string | null;
  outcome: string | null;
}

/** Durable state of the CI-repair round. */
export interface CiRepairRoundRecord {
  /** True when the newest `ci_repair` is newer than the newest merge hold. */
  inRound: boolean;
  /** Head SHA whose CI failed (the `ci_repair` row's `metadata.headSha`). */
  failedHeadSha: string | null;
  /** Newest publication record written after that `ci_repair`, if any. */
  publish: PublishRecord | null;
}

function parseMeta(raw: string | null): Record<string, unknown> {
  if (!raw) return {};
  try {
    const v: unknown = JSON.parse(raw);
    return v && typeof v === 'object' ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function str(v: unknown): string | null {
  return typeof v === 'string' && v.length > 0 ? v : null;
}

/**
 * Derive the round from transition rows (any order).
 *
 * A round is open while the newest `ci_repair` is newer than the newest merge
 * hold, so a second pass after a `verify_repair` bounce still counts — the
 * latest cause alone would miss it (plan §プレモーテム #3).
 *
 * @param rows - Transition rows of the task / タスクの遷移行
 * @returns The round record / CI 修正の回の記録
 */
export function deriveCiRepairRound(rows: readonly RoundTransitionRow[]): CiRepairRoundRecord {
  const sorted = [...rows].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  const repair = sorted.find((r) => r.cause === CI_REPAIR_CAUSE);
  if (!repair) return { inRound: false, failedHeadSha: null, publish: null };
  const hold = sorted.find((r) => r.cause === AWAITING_MERGE_CAUSE);
  const inRound = !hold || repair.createdAt.getTime() > hold.createdAt.getTime();
  const failedHeadSha = str(parseMeta(repair.metadata).headSha);
  const pub = sorted.find(
    (r) =>
      (PUBLISH_CAUSES as readonly string[]).includes(r.cause) &&
      r.createdAt.getTime() >= repair.createdAt.getTime(),
  );
  const publish: PublishRecord | null = pub
    ? {
        cause: pub.cause as PublishRecord['cause'],
        pushedSha: str(parseMeta(pub.metadata).pushedSha),
        outcome: str(parseMeta(pub.metadata).outcome),
      }
    : null;
  return { inRound, failedHeadSha, publish };
}

/**
 * Check names the newest `ci_repair` row failed on (task 1754); in the same
 * instant the larger id is the newer row.
 *
 * @param rows - Transition rows of the task (any order) / タスクの遷移行
 * @returns String entries of its `metadata.failedChecks`, else [] / 失敗した検査名、なければ空
 */
export function latestFailedChecks(
  rows: ReadonlyArray<{
    id?: number;
    cause: string | null;
    createdAt: Date;
    metadata: string | null;
  }>,
): string[] {
  const repair = rows
    .filter((r) => r.cause === CI_REPAIR_CAUSE)
    .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || (b.id ?? 0) - (a.id ?? 0))[0];
  const failed = parseMeta(repair?.metadata ?? null).failedChecks;
  return Array.isArray(failed) ? failed.filter((v): v is string => typeof v === 'string') : [];
}

/** Minimal DB shape so tests can pass a fake instead of Prisma. */
export interface RoundDb {
  workflowTransition: {
    findMany(args: {
      where: { taskId: number; cause: { in: string[] } };
      orderBy: { createdAt: 'desc' };
      take: number;
      select: { cause: true; createdAt: true; metadata: true };
    }): Promise<RoundTransitionRow[]>;
  };
}

/**
 * Read the task's CI-repair round from the transition log.
 *
 * @param taskId - Task id / タスクID
 * @param db - Prisma client or a fake / DB クライアント
 * @returns The round record, or null when the log cannot be read / 読めなければ null
 */
export async function readCiRepairRound(
  taskId: number,
  db: RoundDb = prisma as unknown as RoundDb,
): Promise<CiRepairRoundRecord | null> {
  try {
    const rows = await db.workflowTransition.findMany({
      where: {
        taskId,
        cause: { in: [CI_REPAIR_CAUSE, AWAITING_MERGE_CAUSE, ...PUBLISH_CAUSES] },
      },
      orderBy: { createdAt: 'desc' },
      // Newest rows decide the round; 50 covers the 2-repair cap many times over.
      take: 50,
      select: { cause: true, createdAt: true, metadata: true },
    });
    return deriveCiRepairRound(rows);
  } catch {
    return null;
  }
}
