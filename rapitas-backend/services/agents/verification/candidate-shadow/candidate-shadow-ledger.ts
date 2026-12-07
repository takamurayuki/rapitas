/**
 * candidate-shadow-ledger
 *
 * The stored side of the candidate shadow: the daily slots, the comparisons and
 * the answer they exist for — per candidate, whether the replacement criteria
 * hold. This is the read side an operator calls (loadCandidateSummaries); there
 * is no HTTP route. Not responsible for running candidates.
 */
import { randomUUID } from 'node:crypto';
import { createLogger } from '../../../../config/logger';
import { appendEvent } from '../../../memory/timeline';
import type { TierProblem } from '../../../workflow/verifier-tier-relief/relief-ledger';
import { readCandidateShadowConfig } from './candidate-shadow-policy';
import {
  CANDIDATE_MIN_AGREE_RATE,
  CANDIDATE_MIN_COUNT,
  CANDIDATE_RESERVATION_ACTOR,
  CANDIDATE_SHADOW_EVENT,
  CANDIDATE_WINDOW,
  type CandidateShadowRow,
  type CandidateSummary,
} from './candidate-shadow-types';

const log = createLogger('verification:candidate-shadow');

/** Rows read per page; every page is read. */
const PAGE_SIZE = 1000;

const timeOf = (r: CandidateShadowRow) => Date.parse(r.reviewedAt);

function average(values: Array<number | null>): number | null {
  const known = values.filter((v): v is number => typeof v === 'number');
  return known.length > 0 ? known.reduce((a, b) => a + b, 0) / known.length : null;
}

function summarise(
  candidateKey: string,
  rows: readonly CandidateShadowRow[],
  problems: readonly TierProblem[],
): CandidateSummary {
  // The same diff reviewed again in the same role counts once (the earliest; at
  // the same instant the first stored, as the sort is stable over id order).
  const first = new Map<string, CandidateShadowRow>();
  for (const r of [...rows].sort((a, b) => timeOf(a) - timeOf(b))) {
    const key = `${r.taskId}:${r.diffFingerprint}:${r.role}`;
    if (!first.has(key)) first.set(key, r);
  }
  const all = [...first.values()];
  const judged = all.filter((r) => r.match !== null).slice(-CANDIDATE_WINDOW);
  let candidatePassed = 0;
  let candidateBounced = 0;
  let currentPassed = 0;
  let currentBounced = 0;
  for (const r of judged) {
    const bouncedLater = problems.some((p) => p.taskId === r.taskId && p.at.getTime() > timeOf(r));
    if (r.currentVerdict === 'pass') {
      currentPassed += 1;
      if (bouncedLater) currentBounced += 1;
    }
    if (r.candidateVerdict === 'pass') {
      candidatePassed += 1;
      // A fail the candidate alone would have passed is a bounce it missed.
      if (bouncedLater || r.currentVerdict === 'fail') candidateBounced += 1;
    }
  }
  const matched = judged.filter((r) => r.match).length;
  const agreement = judged.length > 0 ? matched / judged.length : null;
  const candidateBounceRate = candidatePassed > 0 ? candidateBounced / candidatePassed : null;
  const currentBounceRate = currentPassed > 0 ? currentBounced / currentPassed : null;
  const sum = (pick: (r: CandidateShadowRow) => number) =>
    judged.reduce((total, r) => total + pick(r), 0);
  return {
    candidateKey,
    count: judged.length,
    matched,
    mismatched: judged.length - matched,
    unknown: all.filter((r) => r.match === null).length,
    agreement,
    candidatePassed,
    candidateBounced,
    currentPassed,
    currentBounced,
    candidateBounceRate,
    currentBounceRate,
    // Findings without a criterion cannot be paired, so they are not "one side only".
    candidateOnlyFindings: sum((r) => r.candidateOnlyHashes.length),
    currentOnlyFindings: sum((r) => r.currentOnlyHashes.length),
    avgCandidateDurationMs: average(judged.map((r) => r.candidateDurationMs)),
    avgCurrentDurationMs: average(judged.map((r) => r.currentDurationMs)),
    avgCandidateTokens: average(judged.map((r) => r.candidateTokens)),
    avgCurrentTokens: average(judged.map((r) => r.currentTokens)),
    meetsCriteria:
      judged.length >= CANDIDATE_MIN_COUNT &&
      (agreement ?? 0) >= CANDIDATE_MIN_AGREE_RATE &&
      candidateBounceRate !== null &&
      currentBounceRate !== null &&
      candidateBounceRate <= currentBounceRate,
  };
}

/**
 * Judge every candidate. Pure.
 *
 * @param rows - Stored comparisons, any order / 記録された比較
 * @param problems - Problems on those tasks / 後で見つかった問題
 * @param candidateKeys - Candidates to report even without records / 記録が無くても返す候補
 * @returns One summary per candidate / 候補ごとの集計と基準判定
 */
export function evaluateCandidates(
  rows: readonly CandidateShadowRow[],
  problems: readonly TierProblem[],
  candidateKeys: readonly string[] = [],
): CandidateSummary[] {
  const keys = new Set([...rows.map((r) => r.candidateKey), ...candidateKeys]);
  return [...keys].map((key) =>
    summarise(
      key,
      rows.filter((r) => r.candidateKey === key),
      problems,
    ),
  );
}

function parseRow(raw: string): CandidateShadowRow | null {
  try {
    const v = JSON.parse(raw) as Partial<CandidateShadowRow> | null;
    const valid =
      typeof v?.taskId === 'number' &&
      typeof v.candidateKey === 'string' &&
      typeof v.role === 'string' &&
      typeof v.diffFingerprint === 'string' &&
      typeof v.reviewedAt === 'string' &&
      Array.isArray(v.candidateOnlyHashes) &&
      Array.isArray(v.currentOnlyHashes) &&
      typeof v.uncriteriaCount === 'object' &&
      v.uncriteriaCount !== null;
    return valid ? (v as CandidateShadowRow) : null;
  } catch {
    return null;
  }
}

// NOTE: A newest-N cap would cut before the de-duplication and could turn unmet
// criteria into met ones, so every page is read and a partial read throws. The
// upper id is fixed first: rows added while reading belong to the next read.
async function readRows(): Promise<CandidateShadowRow[]> {
  const { prisma } = await import('../../../../config/database');
  const newest = await prisma.timelineEvent.findFirst({
    where: { eventType: CANDIDATE_SHADOW_EVENT },
    orderBy: { id: 'desc' },
    select: { id: true },
  });
  const rows: CandidateShadowRow[] = [];
  if (!newest) return rows;
  let afterId = 0;
  for (;;) {
    const page = await prisma.timelineEvent.findMany({
      where: { eventType: CANDIDATE_SHADOW_EVENT, id: { gt: afterId, lte: newest.id } },
      orderBy: { id: 'asc' },
      take: PAGE_SIZE,
      select: { id: true, payload: true },
    });
    for (const event of page) {
      const row = parseRow(event.payload);
      if (row) rows.push(row);
    }
    if (page.length < PAGE_SIZE) return rows;
    const lastId = page[page.length - 1]?.id;
    if (typeof lastId !== 'number' || lastId <= afterId) {
      throw new Error('candidate shadow ledger: cannot read past a full page');
    }
    afterId = lastId;
  }
}

/** Runs behind one day's rows: the slots, plus comparisons stored without one. */
function runsIn(events: ReadonlyArray<{ actorId: string | null; payload: string }>): number {
  let slots = 0;
  const unslotted = new Set<string>();
  for (const event of events) {
    if (event.actorId === CANDIDATE_RESERVATION_ACTOR) {
      slots += 1;
      continue;
    }
    const row = parseRow(event.payload);
    if (row && !row.reservationId) {
      unslotted.add(`${row.candidateKey}:${row.taskId}:${row.diffFingerprint}:${row.reviewedAt}`);
    }
  }
  return slots + unslotted.size;
}

const midnightOf = (at: Date) => new Date(at.getFullYear(), at.getMonth(), at.getDate());

/** Reservations of this process run one at a time. */
let queue: Promise<unknown> = Promise.resolve();

/**
 * Take one run from today's cap, shared by all candidates. The slot is stored
 * before the call starts and never given back, so a running, failed, unrecorded
 * or pre-restart run still counts.
 *
 * @param args.cap - Runs allowed per local day / 1日の上限
 * @param args.clock - Current time, read on every attempt / 現在時刻
 * @returns The slot id, or null when the run must not start / 起動不可は null
 * @throws {Error} When the slot cannot be read or stored / 予約できない場合
 */
export function reserveShadowRun(args: {
  cap: number;
  taskId: number;
  candidateKey: string;
  diffFingerprint: string;
  clock?: () => Date;
}): Promise<string | null> {
  const { cap, clock = () => new Date(), ...run } = args;
  if (cap <= 0) return Promise.resolve(null);
  const take = async (): Promise<string | null> => {
    const { prisma } = await import('../../../../config/database');
    const { withReservationTransaction } = await import('../../../workflow/repair-queue-acquire');
    const taken = await withReservationTransaction(prisma, async (tx) => {
      const now = clock();
      const from = midnightOf(now);
      const to = new Date(from.getFullYear(), from.getMonth(), from.getDate() + 1);
      const events = await tx.timelineEvent.findMany({
        where: { eventType: CANDIDATE_SHADOW_EVENT, createdAt: { gte: from, lt: to } },
        select: { actorId: true, payload: true },
      });
      if (runsIn(events) >= cap) return null;
      const reservationId = randomUUID();
      await tx.timelineEvent.create({
        data: {
          eventType: CANDIDATE_SHADOW_EVENT,
          actorType: 'system',
          actorId: CANDIDATE_RESERVATION_ACTOR,
          payload: JSON.stringify({ kind: 'reservation', reservationId, ...run }),
          correlationId: `task-${run.taskId}`,
          createdAt: now,
        },
      });
      return { reservationId, day: from.getTime() };
    });
    // Committed after midnight: the slot belongs to yesterday, so nothing starts.
    if (!taken || midnightOf(clock()).getTime() !== taken.day) return null;
    return taken.reservationId;
  };
  const result = queue.then(take);
  queue = result.catch(() => {});
  return result;
}

/**
 * Whether each candidate meets the replacement criteria, from the records.
 *
 * @param deps.loadProblems - Problem reader (default: the tier ledger's) / 問題の読み取り
 * @returns One summary per recorded or configured candidate / 候補ごとの集計
 * @throws {Error} When the records or the problems cannot be read / 読み取り失敗
 */
export async function loadCandidateSummaries(
  deps: { loadProblems?: (taskIds: number[], now: Date) => Promise<TierProblem[]> } = {},
): Promise<CandidateSummary[]> {
  const rows = await readRows();
  const taskIds = [...new Set(rows.map((r) => r.taskId))];
  const load =
    deps.loadProblems ??
    (await import('../../../workflow/verifier-tier-relief/relief-ledger')).loadProblems;
  const problems = taskIds.length > 0 ? await load(taskIds, new Date()) : [];
  return evaluateCandidates(rows, problems, readCandidateShadowConfig().candidates);
}

/**
 * Store one comparison. Never throws.
 *
 * @param row - The comparison / 比較の1件
 */
export async function recordCandidateRow(row: CandidateShadowRow): Promise<void> {
  try {
    await appendEvent({
      eventType: CANDIDATE_SHADOW_EVENT,
      actorType: 'system',
      payload: { ...row },
      correlationId: `task-${row.taskId}`,
    });
  } catch (err) {
    log.warn({ err, taskId: row.taskId }, '[candidate-shadow] record not written');
  }
}
