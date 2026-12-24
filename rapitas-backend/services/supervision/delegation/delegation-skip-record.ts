/**
 * delegation-skip-record
 *
 * Keeps, for each stopped question ラピ left to a person, the last reason why
 * (task 2292), and counts those reasons for the delegation overview. NOT
 * responsible for judging eligibility: it only stores what the pass decided.
 */
import { createLogger } from '../../../config/logger';
import { parseDelegationMarker } from '../../workflow/delegated-answer-marker';
import type { ExclusionReason } from './delegation-exclusion';
import { DELEGATED_ANSWER_CAPABILITY } from './delegation-policy';

const log = createLogger('supervision:delegation-skip');

/** capabilityId of the one row kept per stopped question. */
export const DELEGATION_SKIP_CAPABILITY = 'supervision.delegation-skip';

const WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/** Why the pass left a question to a person. */
export type DelegationSkipReason = ExclusionReason | 'no_question' | 'no_shadow' | 'no_activation';

interface SkipRow {
  id: number;
  argumentsJson: string | null;
  resultJson: string | null;
}

/** The slice of the Prisma client the record is written through. */
export interface DelegationSkipWriteDb {
  assistantAction: {
    findMany(args: unknown): Promise<SkipRow[]>;
    create(args: unknown): Promise<unknown>;
    updateMany(args: unknown): Promise<unknown>;
  };
}

/** The slice of the Prisma client the counts are read through. */
export interface DelegationSkipReadDb {
  assistantAction: { findMany(args: unknown): Promise<SkipRow[]> };
  workflowTransition: { findMany(args: unknown): Promise<{ metadata: string | null }[]> };
}

function storedReason(resultJson: string | null): string | null {
  try {
    const reason = (JSON.parse(resultJson ?? '') as { reason?: unknown } | null)?.reason;
    return typeof reason === 'string' && reason.length > 0 ? reason : null;
  } catch {
    return null;
  }
}

const keyOf = (pauseTransitionId: number) => `skip:pause:${pauseTransitionId}`;

/**
 * Keep `reason` as the newest reason of one stopped question. Never throws: a
 * lost record must not change what the pass does with its questions.
 *
 * @param db - Prisma client slice. / クライアント
 * @param pause - The `awaiting_question` transition. / 止まった遷移
 * @param reason - Why the question was left. / 答えなかった理由
 */
export async function recordDelegationSkip(
  db: DelegationSkipWriteDb,
  pause: { id: number; taskId: number; createdAt: Date },
  reason: DelegationSkipReason,
): Promise<void> {
  // NOTE: createdAt is the pause time, so the (capabilityId, createdAt) index
  // both finds this row and selects "questions stopped in the last 7 days".
  const where = {
    capabilityId: DELEGATION_SKIP_CAPABILITY,
    createdAt: pause.createdAt,
    argumentsJson: keyOf(pause.id),
  };
  try {
    const rows = await db.assistantAction.findMany({
      where,
      select: { id: true, argumentsJson: true, resultJson: true },
      orderBy: { id: 'asc' },
    });
    const newest = rows[rows.length - 1];
    if (newest && storedReason(newest.resultJson) === reason) return;
    const resultJson = JSON.stringify({
      reason,
      pauseTransitionId: pause.id,
      taskId: pause.taskId,
    });
    if (newest) {
      await db.assistantAction.updateMany({ where, data: { resultJson } });
      return;
    }
    await db.assistantAction.create({
      data: { ...where, status: 'executed', taskId: pause.taskId, resultJson },
    });
  } catch (err) {
    log.warn({ err, pauseTransitionId: pause.id, reason }, '[delegation] skip reason not recorded');
  }
}

/** Keys of the pauses ラピ answered, from the audit records and the marked transitions. */
async function answeredKeys(db: DelegationSkipReadDb, since: Date): Promise<Set<string>> {
  const answered = new Set<string>();
  // Both sources: the audit write may fail, and the marked transition is the record of truth.
  const audits = await db.assistantAction.findMany({
    where: { capabilityId: DELEGATED_ANSWER_CAPABILITY, createdAt: { gte: since } },
    select: { argumentsJson: true },
  });
  for (const a of audits) {
    const id = /^delegated:pause:(\d+)$/.exec(a.argumentsJson ?? '')?.[1];
    if (id) answered.add(keyOf(Number(id)));
  }
  const marked = await db.workflowTransition.findMany({
    where: { cause: 'question_resolved', createdAt: { gte: since } },
    select: { metadata: true },
  });
  for (const t of marked) {
    const mark = parseDelegationMarker(t.metadata);
    if (mark && mark !== 'unparseable') answered.add(keyOf(mark.pauseTransitionId));
  }
  return answered;
}

/**
 * Count the last reason of each question stopped within 7 days that ラピ did
 * not answer.
 *
 * @param db - Prisma client slice. / クライアント
 * @param now - Clock. / 現在時刻
 * @returns Number of questions per reason. / 理由ごとの件数
 * @throws When the DB cannot be read; "no records" must stay distinguishable. / 読み取り失敗
 */
export async function readSkippedByReason(
  db: DelegationSkipReadDb,
  now: Date,
): Promise<Record<string, number>> {
  const since = new Date(now.getTime() - WINDOW_MS);
  const rows = await db.assistantAction.findMany({
    where: { capabilityId: DELEGATION_SKIP_CAPABILITY, createdAt: { gte: since } },
    select: { id: true, argumentsJson: true, resultJson: true },
    orderBy: { id: 'asc' },
  });
  // Another process may have written a second row for a pause: the newest one counts.
  const byPause = new Map<string, string>();
  for (const row of rows) {
    const reason = storedReason(row.resultJson);
    if (reason === null || row.argumentsJson === null) {
      log.warn({ actionId: row.id }, '[delegation] unreadable skip record is not counted');
      continue;
    }
    byPause.set(row.argumentsJson, reason);
  }
  const counts: Record<string, number> = {};
  if (byPause.size === 0) return counts;
  const answered = await answeredKeys(db, since);
  for (const [key, reason] of byPause) {
    if (!answered.has(key)) counts[reason] = (counts[reason] ?? 0) + 1;
  }
  return counts;
}
