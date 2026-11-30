/**
 * outcome-collect
 *
 * Gathers which knowledge was actually used on which task (worker usage
 * declarations and ラピ's adopted evidence) and classifies what happened to
 * that task afterwards. Not responsible for changing any knowledge entry.
 */
import { BOUNCE_NUMERATOR_CAUSES } from '../../assistant/status/bounce-rate';
import { normalizeBouncePattern } from '../../self-improvement/bounce-reason-classifier';
import type { SleepDb } from './sleep-db';

/** `ActivityLog.action` written by decision-ledger/settle-knowledge.ts. */
const ENTRY_USAGE_ACTION = 'knowledge_entry_usage';

const DAY_MS = 86_400_000;

/** One entry used on one task: the reconsolidation unit. */
export interface UsageUnit {
  entryId: number;
  taskId: number;
  /** Earliest use seen in the window. */
  usedAt: Date;
  /** A worker declared it used: its declaration covers the whole task. */
  hasWorkerUse: boolean;
  sources: Array<'worker' | 'rapi'>;
}

/** Outcome classes, lightest first. Bounces never disappear, so a unit only moves right. */
export const OUTCOME_ORDER = ['completed', 'bounced', 'recurred'] as const;
export type OutcomeClass = (typeof OUTCOME_ORDER)[number];

/** Unit key shared by the collector and the ledger reader. */
export function unitKey(entryId: number, taskId: number): string {
  return `${entryId}:${taskId}`;
}

function parseJson(raw: string | null): Record<string, unknown> | null {
  try {
    const v: unknown = raw ? JSON.parse(raw) : null;
    return v && typeof v === 'object' ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * Collect usage units from the last `windowDays` days.
 *
 * Worker: `knowledge_entry_usage` rows with `used: true`. ラピ:
 * `memory_recall_attempt` with `source: 'rapi'`, no `asOf` (evaluation replays),
 * a numeric `taskId`, and items whose role is `single` or `adopted`.
 *
 * @param db - DB. / DB
 * @param now - Reference time. / 基準時刻
 * @param windowDays - Look-back window. / 遡る日数
 * @returns Units keyed by entry and task. / (知識, タスク) ごとの使用
 */
export async function collectUsageUnits(
  db: Pick<SleepDb, 'activityLog' | 'timelineEvent'>,
  now: Date,
  windowDays: number,
): Promise<UsageUnit[]> {
  const since = new Date(now.getTime() - windowDays * DAY_MS);
  const units = new Map<string, UsageUnit>();
  const add = (entryId: number, taskId: number, at: Date, source: 'worker' | 'rapi') => {
    const key = unitKey(entryId, taskId);
    const cur = units.get(key);
    if (!cur) {
      units.set(key, {
        entryId,
        taskId,
        usedAt: at,
        hasWorkerUse: source === 'worker',
        sources: [source],
      });
      return;
    }
    if (at < cur.usedAt) cur.usedAt = at;
    if (source === 'worker') cur.hasWorkerUse = true;
    if (!cur.sources.includes(source)) cur.sources.push(source);
  };

  const usage = await db.activityLog.findMany({
    where: { action: ENTRY_USAGE_ACTION, createdAt: { gte: since } },
    select: { taskId: true, metadata: true, createdAt: true },
  });
  for (const row of usage) {
    const m = parseJson(row.metadata);
    if (row.taskId == null || !m || m.used !== true || !Number.isSafeInteger(m.entryId)) continue;
    add(m.entryId as number, row.taskId, row.createdAt, 'worker');
  }

  const recalls = await db.timelineEvent.findMany({
    where: { eventType: 'memory_recall_attempt', createdAt: { gte: since } },
    select: { payload: true, createdAt: true },
  });
  for (const row of recalls) {
    const p = parseJson(row.payload);
    if (!p || p.source !== 'rapi' || p.asOf != null || !Number.isSafeInteger(p.taskId)) continue;
    if (!Array.isArray(p.items)) continue;
    for (const item of p.items as Array<Record<string, unknown>>) {
      if (item?.role !== 'single' && item?.role !== 'adopted') continue;
      const ref = typeof item.ref === 'string' ? /^K-(\d+)$/.exec(item.ref) : null;
      if (!ref) continue;
      const entryId = Number(ref[1]);
      if (Number.isSafeInteger(entryId)) add(entryId, p.taskId as number, row.createdAt, 'rapi');
    }
  }
  return [...units.values()];
}

/** A transition as the classifier needs it. */
export interface OutcomeTransition {
  cause: string;
  metadata: string | null;
  createdAt: Date;
}

/** Undetermined: no terminal signal yet (or completion before the use). */
export type ClassifiedOutcome = OutcomeClass | 'undetermined';

function reasonPattern(metadata: string | null): string {
  const m = parseJson(metadata);
  const reason = m?.reason;
  const text = typeof reason === 'string' ? reason : reason == null ? '' : JSON.stringify(reason);
  return normalizeBouncePattern(text);
}

/**
 * Classify what happened to a task after a use, heaviest first.
 *
 * `recurred`: two or more bounces with the same normalized reason;
 * `bounced`: one or more bounces; `completed`: the task is done (and, with a
 * `since`, finished after it); otherwise `undetermined`.
 *
 * @param input.taskStatus - Task.status. / タスクの状態
 * @param input.transitions - The task's transitions. / 遷移
 * @param input.completionAt - When the task finished, if known. / 完了時刻
 * @param input.since - Only count what happened after this; null = whole task. / 起点
 * @returns Outcome class. / 結果の区分
 */
export function classifyOutcome(input: {
  taskStatus: string | null;
  transitions: OutcomeTransition[];
  completionAt: Date | null;
  since: Date | null;
}): ClassifiedOutcome {
  const { since } = input;
  const bounces = input.transitions.filter(
    (t) => BOUNCE_NUMERATOR_CAUSES.includes(t.cause) && (since == null || t.createdAt > since),
  );
  const seen = new Map<string, number>();
  for (const b of bounces) {
    const pattern = reasonPattern(b.metadata);
    // An empty pattern carries no wording, so two of them are not "the same finding".
    if (!pattern) continue;
    const n = (seen.get(pattern) ?? 0) + 1;
    if (n >= 2) return 'recurred';
    seen.set(pattern, n);
  }
  if (bounces.length > 0) return 'bounced';
  if (input.taskStatus !== 'done') return 'undetermined';
  if (since == null) return 'completed';
  return input.completionAt != null && input.completionAt > since ? 'completed' : 'undetermined';
}

/** What the classifier needs about the tasks of a batch. */
export interface TaskOutcomeFacts {
  status: Map<number, string>;
  completionAt: Map<number, Date>;
  transitions: Map<number, OutcomeTransition[]>;
}

const IN_CHUNK = 500;

/**
 * Load status, completion time and bounce transitions for a set of tasks.
 * Completion prefers TaskDeliverableCompletion: Task.completedAt is not
 * written on every path.
 *
 * @param db - DB. / DB
 * @param taskIds - Task ids. / タスクID
 * @returns Facts per task. / タスクごとの事実
 */
export async function loadTaskOutcomeFacts(
  db: Pick<SleepDb, 'task' | 'workflowTransition' | 'taskDeliverableCompletion'>,
  taskIds: number[],
): Promise<TaskOutcomeFacts> {
  const facts: TaskOutcomeFacts = {
    status: new Map(),
    completionAt: new Map(),
    transitions: new Map(),
  };
  for (let i = 0; i < taskIds.length; i += IN_CHUNK) {
    const ids = taskIds.slice(i, i + IN_CHUNK);
    const tasks = await db.task.findMany({
      where: { id: { in: ids } },
      select: { id: true, status: true, completedAt: true },
    });
    for (const t of tasks) {
      facts.status.set(t.id, t.status);
      if (t.completedAt) facts.completionAt.set(t.id, t.completedAt);
    }
    const done = await db.taskDeliverableCompletion.findMany({
      where: { taskId: { in: ids } },
      select: { taskId: true, completedAt: true },
    });
    for (const d of done) facts.completionAt.set(d.taskId, d.completedAt);
    const trs = await db.workflowTransition.findMany({
      where: { taskId: { in: ids }, cause: { in: [...BOUNCE_NUMERATOR_CAUSES] } },
      select: { taskId: true, cause: true, metadata: true, createdAt: true },
      orderBy: { createdAt: 'asc' },
    });
    for (const tr of trs) {
      const list = facts.transitions.get(tr.taskId) ?? [];
      list.push({ cause: tr.cause, metadata: tr.metadata, createdAt: tr.createdAt });
      facts.transitions.set(tr.taskId, list);
    }
  }
  return facts;
}
