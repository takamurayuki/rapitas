/**
 * relief-ledger
 *
 * Measures the below-tier verifier relief (task 1589): aggregates the recorded
 * verifier-tier verdicts with the problems found after them (diff review, CI,
 * requirement replan, post-completion concerns, a task blocked after it
 * proceeded) into per-tier pass / problem counts for the daily report. Never
 * throws to its callers: the daily report must ship even when the ledger is
 * unreadable. Not responsible for recording verdicts (relief-gate.ts) or for
 * rendering and the comparison notice (relief-notify.ts).
 */
import { createLogger } from '../../../config/logger';
import { TIER_VERDICT_EVENT, type TierVerdictRecord } from './relief-gate';

const log = createLogger('workflow:verifier-tier-relief');

/** Standard passes the comparison waits for ("30回を超えたら" — so the 31st). */
export const STANDARD_PASS_COMPARISON_THRESHOLD = 30;

/** Where a problem after a verdict was found. */
export type TierProblemKind = 'jury' | 'ci' | 'requirement' | 'postMerge' | 'blockedAfterProceed';

/** Every problem kind, in report order. */
export const KINDS: TierProblemKind[] = [
  'jury',
  'ci',
  'requirement',
  'postMerge',
  'blockedAfterProceed',
];

/** One recorded verdict as the aggregation reads it. */
export interface TierVerdictRow {
  payload: Partial<TierVerdictRecord>;
  createdAt: Date;
}

/** One problem found on a task at a time (blockedAfterProceed: the task is blocked now). */
export interface TierProblem {
  taskId: number;
  kind: TierProblemKind;
  at: Date;
}

/** Pass / problem counts of one group of proceeded verdicts. */
export interface TierBucket {
  proceeded: number;
  withProblem: number;
  /** withProblem / proceeded, or null with no passes. */
  rate: number | null;
  byKind: Record<TierProblemKind, number>;
}

/** The whole ledger since recording began. */
export interface TierLedger {
  /** Below-tier verdicts let through by the relief. */
  belowTierRelieved: TierBucket;
  /** Below-tier verdicts held (not in any denominator). */
  belowTierHeld: number;
  /** Every proceeded verdict grouped by the verifier's tier. */
  byTier: Record<string, TierBucket>;
  /** Proceeded verdicts by a standard verifier (the comparison's trigger). */
  standardProceeded: number;
}

function emptyBucket(): TierBucket {
  return {
    proceeded: 0,
    withProblem: 0,
    rate: null,
    byKind: { jury: 0, ci: 0, requirement: 0, postMerge: 0, blockedAfterProceed: 0 },
  };
}

function addTo(bucket: TierBucket, kinds: Set<TierProblemKind>): void {
  bucket.proceeded += 1;
  if (kinds.size > 0) bucket.withProblem += 1;
  for (const k of kinds) bucket.byKind[k] += 1;
  bucket.rate = bucket.withProblem / bucket.proceeded;
}

/**
 * Aggregate verdicts and later problems. Pure. A verdict is counted once per
 * (taskId, verify.md sha256) — the HTTP save and the CLI epilogue may both
 * record it — at its earliest record; a problem counts when it is on the same
 * task and later than that record.
 *
 * @param verdicts - Recorded verdicts / 記録された判定
 * @param problems - Problems found on those tasks / 後で見つかった問題
 * @returns The ledger / 集計結果
 */
export function aggregateTierLedger(
  verdicts: TierVerdictRow[],
  problems: TierProblem[],
): TierLedger {
  const firstByKey = new Map<string, TierVerdictRow>();
  const heldKeys = new Set<string>();
  const ordered = [...verdicts].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  for (const v of ordered) {
    const p = v.payload;
    if (typeof p.taskId !== 'number') continue;
    const key = `${p.taskId}:${p.verifySha256 ?? ''}`;
    if (p.proceeded === true) {
      if (!firstByKey.has(key)) firstByKey.set(key, v);
    } else if (p.belowTier === true) heldKeys.add(key);
  }
  const ledger: TierLedger = {
    belowTierRelieved: emptyBucket(),
    belowTierHeld: [...heldKeys].filter((k) => !firstByKey.has(k)).length,
    byTier: {},
    standardProceeded: 0,
  };
  for (const v of firstByKey.values()) {
    const p = v.payload;
    const kinds = new Set(
      problems
        .filter((x) => x.taskId === p.taskId && x.at.getTime() > v.createdAt.getTime())
        .map((x) => x.kind),
    );
    const tier = p.verifierTier ?? 'unknown';
    ledger.byTier[tier] ??= emptyBucket();
    addTo(ledger.byTier[tier], kinds);
    if (tier === 'standard') ledger.standardProceeded += 1;
    if (p.belowTier === true && p.relieved === true) addTo(ledger.belowTierRelieved, kinds);
  }
  return ledger;
}

function parseJson(raw: unknown): Record<string, unknown> | null {
  if (raw && typeof raw === 'object') return raw as Record<string, unknown>;
  if (typeof raw !== 'string') return null;
  try {
    const v: unknown = JSON.parse(raw);
    return v && typeof v === 'object' ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function concernSource(tags: string): string {
  const arr = (() => {
    try {
      return JSON.parse(tags) as unknown;
    } catch {
      return null;
    }
  })();
  const tag = Array.isArray(arr)
    ? arr.find((t): t is string => typeof t === 'string' && t.startsWith('source:'))
    : undefined;
  return tag ? tag.slice('source:'.length) : 'unknown';
}

/** Rows read per page of the cumulative verdict ledger. */
export const LEDGER_PAGE_SIZE = 1000;

/** Task ids per IN (...) query: keeps SQLite under its bound-variable limit. */
const TASK_ID_CHUNK = 500;

/**
 * The problems found on tasks, from every source this ledger reads. Shared with
 * the light-seat ledger so bounces are read one way.
 *
 * @param taskIds - Tasks to look up / 対象タスク
 * @param now - Reference time for "blocked now" / 「いまブロック中」の基準時刻
 * @returns Problems in no particular order / 見つかった問題
 */
export async function loadProblems(taskIds: number[], now: Date): Promise<TierProblem[]> {
  const out: TierProblem[] = [];
  for (let i = 0; i < taskIds.length; i += TASK_ID_CHUNK) {
    out.push(...(await loadProblemsChunk(taskIds.slice(i, i + TASK_ID_CHUNK), now)));
  }
  return out;
}

async function loadProblemsChunk(taskIds: number[], now: Date): Promise<TierProblem[]> {
  const { prisma } = await import('../../../config/database');
  const { POST_COMPLETION_MISS_SOURCES } =
    await import('../../self-improvement/detection-miss-ledger');
  const correlationIds = taskIds.map((id) => `task-${id}`);
  const [transitions, stops, concerns, tasks] = await Promise.all([
    prisma.workflowTransition.findMany({
      where: {
        taskId: { in: taskIds },
        cause: { in: ['verify_repair', 'ci_repair', 'requirement_evidence_replan'] },
      },
      select: { taskId: true, cause: true, metadata: true, createdAt: true },
    }),
    prisma.timelineEvent.findMany({
      where: {
        eventType: 'adversarial_review_gate_completed',
        correlationId: { in: correlationIds },
      },
      select: { payload: true, createdAt: true },
    }),
    prisma.knowledgeEntry.findMany({
      where: { sourceType: 'concern', taskId: { in: taskIds } },
      select: { taskId: true, tags: true, createdAt: true },
    }),
    prisma.task.findMany({
      where: { id: { in: taskIds } },
      select: { id: true, status: true, completedAt: true },
    }),
  ]);
  const out: TierProblem[] = [];
  for (const t of transitions) {
    if (t.cause === 'ci_repair') out.push({ taskId: t.taskId, kind: 'ci', at: t.createdAt });
    else if (t.cause === 'requirement_evidence_replan')
      out.push({ taskId: t.taskId, kind: 'requirement', at: t.createdAt });
    // Only the jury passes findings as a bounce's grounds (repair-cause.ts).
    else if (Array.isArray(parseJson(t.metadata)?.findings))
      out.push({ taskId: t.taskId, kind: 'jury', at: t.createdAt });
  }
  for (const e of stops) {
    const p = parseJson(e.payload);
    if (p?.outcome === 'stopped' && typeof p.taskId === 'number')
      out.push({ taskId: p.taskId, kind: 'jury', at: e.createdAt });
  }
  const byId = new Map(tasks.map((t) => [t.id, t]));
  for (const c of concerns) {
    const task = c.taskId != null ? byId.get(c.taskId) : undefined;
    // Same precision-first rule as detection-miss-ledger.ts: filed after completion, by a real reviewer.
    if (!task?.completedAt || !['completed', 'done'].includes(task.status)) continue;
    if (c.createdAt.getTime() < task.completedAt.getTime()) continue;
    if (!POST_COMPLETION_MISS_SOURCES.has(concernSource(c.tags))) continue;
    out.push({ taskId: task.id, kind: 'postMerge', at: c.createdAt });
  }
  for (const t of tasks) {
    if (t.status === 'blocked') out.push({ taskId: t.id, kind: 'blockedAfterProceed', at: now });
  }
  return out;
}

/**
 * Read every recorded verdict and the problems found after them. Never throws.
 *
 * @param now - Reference time for "blocked now" / 「いまブロック中」の基準時刻
 * @returns The ledger, or null when it cannot be read / 集計（読めなければ null）
 */
export async function loadTierLedger(now: Date = new Date()): Promise<TierLedger | null> {
  try {
    const { prisma } = await import('../../../config/database');
    // NOTE: Paged by id until a short page — the ledger is cumulative, so a
    // fixed cap silently dropped every verdict past it (verify R3, 2026-11-28).
    const rows: Array<{ id?: number; payload: unknown; createdAt: Date }> = [];
    let afterId = 0;
    for (;;) {
      const page = await prisma.timelineEvent.findMany({
        where: { eventType: TIER_VERDICT_EVENT, id: { gt: afterId } },
        orderBy: { id: 'asc' },
        select: { id: true, payload: true, createdAt: true },
        take: LEDGER_PAGE_SIZE,
      });
      rows.push(...page);
      if (page.length < LEDGER_PAGE_SIZE) break;
      const lastId = page[page.length - 1]?.id;
      // A full page without a usable id cannot be continued; stop rather than loop.
      if (typeof lastId !== 'number' || lastId <= afterId) break;
      afterId = lastId;
    }
    const verdicts = rows.map((r) => ({
      payload: (parseJson(r.payload) ?? {}) as Partial<TierVerdictRecord>,
      createdAt: r.createdAt,
    }));
    const taskIds = [
      ...new Set(verdicts.map((v) => v.payload.taskId).filter((id) => typeof id === 'number')),
    ] as number[];
    const problems = taskIds.length > 0 ? await loadProblems(taskIds, now) : [];
    return aggregateTierLedger(verdicts, problems);
  } catch (err) {
    log.warn({ err }, '[tier-relief] ledger unreadable — omitted from the report');
    return null;
  }
}
