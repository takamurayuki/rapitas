/**
 * outcome-reconsolidation
 *
 * Nightly re-weighing of used knowledge by its task's outcome: raises or
 * lowers `confidence`, records every change with its reason in
 * KnowledgeReconsolidation (which also makes a re-run a no-op), and moves an
 * active entry that kept missing to dormant. Never rewrites an entry's content.
 */
import { createLogger } from '../../../config/logger';
import {
  OUTCOME_ORDER,
  classifyOutcome,
  collectUsageUnits,
  loadTaskOutcomeFacts,
  unitKey,
  type OutcomeClass,
  type UsageUnit,
} from './outcome-collect';
import { applyMissStreak } from './outcome-miss-streak';
import { MERGED_INTO_PREFIX, SLEEP_SOURCE_TYPES, yieldToLoop } from './sleep-config';
import type { RunSleepTx, SleepDb } from './sleep-db';

const log = createLogger('memory:sleep:outcome');

/** Ledger `triggerSource` prefix of an outcome row. */
export const OUTCOME_TRIGGER_PREFIX = 'sleep:outcome:';

/** Cumulative confidence change per class; a worsening adds only the difference. */
export const OUTCOME_CUMULATIVE: Record<OutcomeClass, number> = {
  completed: 0.05,
  bounced: -0.05,
  recurred: -0.1,
};

const LABEL: Record<OutcomeClass, string> = {
  completed: '完了',
  bounced: '差し戻し',
  recurred: '同じ指摘の再発',
};

const MIN_CONFIDENCE = 0.1;
const MAX_CONFIDENCE = 1.0;
const DAY_MS = 86_400_000;

const TRIGGER_RE = /^sleep:outcome:k(\d+):t(\d+):(completed|bounced|recurred)$/;

/** Result of one stage run. */
export interface OutcomeReconResult {
  applied: number;
  skippedDuplicate: number;
  skippedIneligible: number;
  undetermined: number;
  deferred: number;
  toDormant: number;
  /** Miss-streak checks that threw; their entries are re-checked next run. */
  missStreakErrors: number;
  timedOut: boolean;
}

function severity(c: OutcomeClass | undefined): number {
  return c ? OUTCOME_ORDER.indexOf(c) : -1;
}

function heavier(a: OutcomeClass | undefined, b: OutcomeClass): OutcomeClass {
  return severity(b) > severity(a) ? b : (a as OutcomeClass);
}

/** Parse an outcome row's trigger source. */
export function parseOutcomeTrigger(
  trigger: string | null,
): { entryId: number; taskId: number; cls: OutcomeClass } | null {
  const m = trigger ? TRIGGER_RE.exec(trigger) : null;
  return m ? { entryId: Number(m[1]), taskId: Number(m[2]), cls: m[3] as OutcomeClass } : null;
}

function round(v: number): number {
  return Math.round(v * 1e6) / 1e6;
}

/**
 * Order units: never-applied first, then applied ones that can still worsen,
 * each oldest first, so a cap never starves the same units every night.
 */
function orderUnits(
  units: UsageUnit[],
  applied: Map<string, OutcomeClass>,
): { queue: UsageUnit[]; settled: number } {
  const byAge = (a: UsageUnit, b: UsageUnit) =>
    a.usedAt.getTime() - b.usedAt.getTime() || a.entryId - b.entryId || a.taskId - b.taskId;
  const fresh = units.filter((u) => !applied.has(unitKey(u.entryId, u.taskId))).sort(byAge);
  const open = units
    .filter((u) => {
      const c = applied.get(unitKey(u.entryId, u.taskId));
      return c !== undefined && c !== 'recurred';
    })
    .sort(byAge);
  return { queue: [...fresh, ...open], settled: units.length - fresh.length - open.length };
}

/**
 * Re-weigh used knowledge by task outcome.
 *
 * @param p.db - DB (reads). / DB
 * @param p.runTx - Transaction runner (writes). / トランザクション
 * @param p.now - Reference time. / 基準時刻
 * @param p.deadline - Epoch ms to stop at. / 締め切り
 * @param p.maxUnits - Units per night. / 1晩の上限
 * @param p.windowDays - Usage look-back. / 対象期間（日）
 * @returns Counts. / 件数
 */
export async function runOutcomeReconsolidation(p: {
  db: SleepDb;
  runTx: RunSleepTx;
  now: Date;
  deadline: number;
  maxUnits: number;
  windowDays: number;
}): Promise<OutcomeReconResult> {
  const res: OutcomeReconResult = {
    applied: 0,
    skippedDuplicate: 0,
    skippedIneligible: 0,
    undetermined: 0,
    deferred: 0,
    toDormant: 0,
    missStreakErrors: 0,
    timedOut: false,
  };
  const units = await collectUsageUnits(p.db, p.now, p.windowDays);
  if (units.length === 0) return res;

  const since = new Date(p.now.getTime() - p.windowDays * DAY_MS);
  const ledger = await p.db.knowledgeReconsolidation.findMany({
    where: { createdAt: { gte: since }, triggerSource: { startsWith: OUTCOME_TRIGGER_PREFIX } },
    select: { triggerSource: true },
  });
  const applied = new Map<string, OutcomeClass>();
  for (const row of ledger) {
    const t = parseOutcomeTrigger(row.triggerSource);
    if (!t) continue;
    const key = unitKey(t.entryId, t.taskId);
    applied.set(key, heavier(applied.get(key), t.cls));
  }

  const { queue, settled } = orderUnits(units, applied);
  res.skippedDuplicate += settled;
  const batch = queue.slice(0, p.maxUnits);
  res.deferred = queue.length - batch.length;

  const entryIds = [...new Set(batch.map((u) => u.entryId))];
  const entries = new Map(
    (
      await p.db.knowledgeEntry.findMany({
        where: { id: { in: entryIds } },
        select: { id: true, sourceType: true, validationMethod: true },
      })
    ).map((e) => [e.id, e]),
  );
  const facts = await loadTaskOutcomeFacts(p.db, [...new Set(batch.map((u) => u.taskId))]);
  const missed = new Set<number>();

  for (let i = 0; i < batch.length; i++) {
    if (Date.now() >= p.deadline) {
      res.timedOut = true;
      res.deferred += batch.length - i;
      break;
    }
    if (i > 0 && i % 20 === 0) await yieldToLoop();
    const u = batch[i];
    const e = entries.get(u.entryId);
    if (
      !e ||
      !SLEEP_SOURCE_TYPES.includes(e.sourceType) ||
      e.validationMethod?.startsWith(MERGED_INTO_PREFIX)
    ) {
      res.skippedIneligible++;
      continue;
    }
    const cls = classifyOutcome({
      taskStatus: facts.status.get(u.taskId) ?? null,
      transitions: facts.transitions.get(u.taskId) ?? [],
      completionAt: facts.completionAt.get(u.taskId) ?? null,
      since: u.hasWorkerUse ? null : u.usedAt,
    });
    if (cls === 'undetermined') {
      res.undetermined++;
      continue;
    }
    const outcome = await applyOutcome(p.runTx, u, cls);
    if (outcome === 'duplicate') res.skippedDuplicate++;
    else {
      res.applied++;
      if (cls !== 'completed') missed.add(u.entryId);
    }
  }

  // NOTE: entries with a miss already on the ledger are re-checked too, so a
  // streak check that failed after its outcome rows were committed is
  // recovered next night instead of being skipped as "nothing new" (F1).
  for (const [key, cls] of applied) {
    if (cls !== 'completed') missed.add(Number(key.split(':')[0]));
  }
  for (const entryId of missed) {
    if (Date.now() >= p.deadline) {
      res.timedOut = true;
      break;
    }
    try {
      if (await applyMissStreak(p.runTx, entryId)) res.toDormant++;
    } catch (err) {
      res.missStreakErrors++;
      log.warn({ err, entryId }, 'Miss-streak check failed — retried next night');
    }
  }
  log.info(res, 'Outcome reconsolidation finished');
  return res;
}

/**
 * Apply one unit's outcome inside a transaction, re-reading the ledger there
 * so a concurrent run cannot apply the same class twice.
 */
async function applyOutcome(
  runTx: RunSleepTx,
  u: UsageUnit,
  cls: OutcomeClass,
): Promise<'applied' | 'duplicate'> {
  const prefix = `${OUTCOME_TRIGGER_PREFIX}k${u.entryId}:t${u.taskId}:`;
  return runTx(async (tx) => {
    const rows = await tx.knowledgeReconsolidation.findMany({
      where: { entryId: u.entryId, triggerSource: { startsWith: prefix } },
      select: { triggerSource: true },
    });
    let prev: OutcomeClass | undefined;
    for (const r of rows) {
      const t = parseOutcomeTrigger(r.triggerSource);
      if (t) prev = heavier(prev, t.cls);
    }
    if (severity(cls) <= severity(prev)) return 'duplicate';
    const entry = await tx.knowledgeEntry.findUnique({
      where: { id: u.entryId },
      select: { confidence: true, content: true, workspaceId: true },
    });
    if (!entry) return 'duplicate';
    const delta = round(OUTCOME_CUMULATIVE[cls] - (prev ? OUTCOME_CUMULATIVE[prev] : 0));
    const next = round(
      Math.max(MIN_CONFIDENCE, Math.min(MAX_CONFIDENCE, entry.confidence + delta)),
    );
    if (next !== entry.confidence) {
      await tx.knowledgeEntry.update({ where: { id: u.entryId }, data: { confidence: next } });
    }
    const origin = u.sources
      .map((s) => (s === 'worker' ? '担当の使用申告' : 'ラピの採用'))
      .join('・');
    const change =
      next === entry.confidence
        ? `確かさ ${entry.confidence} のまま（${delta > 0 ? '上限' : '下限'}のため変化なし）`
        : `確かさ ${entry.confidence} → ${next}`;
    const was = prev ? `（前回の区分: ${LABEL[prev]}）` : '';
    await tx.knowledgeReconsolidation.create({
      data: {
        entryId: u.entryId,
        workspaceId: entry.workspaceId,
        predictionError: `タスク #${u.taskId} で${origin}として使われ、その後の結果は「${LABEL[cls]}」${was}。${change}`,
        errorMagnitude: Math.abs(delta),
        previousContent: entry.content,
        newContent: entry.content,
        triggerSource: `${prefix}${cls}`,
      },
    });
    return 'applied';
  });
}
