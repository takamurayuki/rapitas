/**
 * Growth Ledger Compute
 *
 * Pure aggregation core of the growth ledger: per-task grouping and the five
 * weekly series. Does not read the database — see index.ts.
 */
import { isCompletionTransition } from '../completion-rows';
import type {
  ConcernStatusLite,
  GrowthLedgerInput,
  GrowthLedgerWindow,
  GrowthTransitionRow,
  TaskEventLite,
} from './types';

export const DAY_MS = 24 * 60 * 60 * 1000;

/** Concern statuses treated as terminal (closed) for recurrence detection. */
const TERMINAL_CONCERN_STATUSES: ReadonlySet<ConcernStatusLite> = new Set([
  'dismissed',
  'resolved',
  'task_created',
]);

/**
 * Collapses raw transition rows into one lifecycle summary per task. Pure —
 * the first half of the testable core.
 *
 * @param rows - Transition rows (any order, full history per task). / 対象遷移行
 * @returns One TaskEventLite per distinct taskId. / タスク毎の集約
 */
export function groupTaskEvents(rows: GrowthTransitionRow[]): TaskEventLite[] {
  const byTask = new Map<number, TaskEventLite>();
  for (const row of rows) {
    let ev = byTask.get(row.taskId);
    if (!ev) {
      ev = {
        taskId: row.taskId,
        completedAt: null,
        hadUserActor: false,
        verifyRepairCount: 0,
        ciRepairCount: 0,
        researchSavedAt: null,
        researchBounced: false,
        planSavedAt: null,
        planBounced: false,
      };
      byTask.set(row.taskId, ev);
    }
    // First completion wins: a re-opened & re-completed task stays attributed
    // to the week it first completed so it never lands in two windows.
    if (isCompletionTransition(row) && (!ev.completedAt || row.createdAt < ev.completedAt)) {
      ev.completedAt = row.createdAt;
    }
    if (row.actor === 'user') ev.hadUserActor = true;
    switch (row.cause) {
      case 'verify_repair':
        ev.verifyRepairCount++;
        break;
      case 'ci_repair':
        ev.ciRepairCount++;
        break;
      case 'file_saved:research':
      case 'phase_completed:researcher':
        // First save wins: first-pass attribution belongs to the attempt week.
        if (!ev.researchSavedAt || row.createdAt < ev.researchSavedAt) {
          ev.researchSavedAt = row.createdAt;
        }
        break;
      case 'file_saved:plan':
      case 'phase_completed:planner':
        if (!ev.planSavedAt || row.createdAt < ev.planSavedAt) {
          ev.planSavedAt = row.createdAt;
        }
        break;
      case 'research_critic_failed':
      case 'research_critic_exhausted':
        ev.researchBounced = true;
        break;
      case 'plan_critic_failed':
      case 'plan_critic_exhausted':
        ev.planBounced = true;
        break;
      default:
        break;
    }
  }
  return Array.from(byTask.values());
}

/**
 * Computes the five growth series over rolling windows counting back from
 * `now`. Pure — the second half of the testable core. Window boundary math
 * mirrors bucketTransitions (loop-metrics.ts): future rows (`age<0`) are
 * excluded, `from` inclusive / `to` exclusive, `floor(age/windowMs)` indexing.
 *
 * @param input - Task summaries, concerns, and KB entries. / 集計入力
 * @param now - Window anchor (newest window ends here). / 窓の基準時刻
 * @param windowDays - Days per window. / 窓の日数
 * @param windowCount - Number of windows. / 窓の数
 * @returns Windows, newest first; empty denominators yield `rate`/`avgPerTask`=null. / 新しい順の窓
 */
export function computeGrowthLedger(
  input: GrowthLedgerInput,
  now: Date,
  windowDays: number,
  windowCount: number,
): GrowthLedgerWindow[] {
  const windowMs = windowDays * DAY_MS;
  const nowMs = now.getTime();

  const indexOf = (at: Date): number => {
    const age = nowMs - at.getTime();
    if (age < 0 || age >= windowMs * windowCount) return -1;
    return Math.floor(age / windowMs);
  };

  const windows: GrowthLedgerWindow[] = [];
  for (let i = 0; i < windowCount; i++) {
    const to = new Date(nowMs - i * windowMs);
    const from = new Date(to.getTime() - windowMs);
    windows.push({
      from: from.toISOString(),
      to: to.toISOString(),
      autonomy: { completed: 0, autonomous: 0, rate: null },
      criticFirstPass: {
        research: { total: 0, firstPass: 0, rate: null },
        plan: { total: 0, firstPass: 0, rate: null },
      },
      repairEfficiency: { completedTasks: 0, totalRepairs: 0, avgPerTask: null },
      defectRecurrence: { newConcerns: 0, recurring: 0, rate: null },
      kbQuality: { total: 0, validated: 0, rate: null },
    });
  }

  for (const ev of input.taskEvents) {
    if (ev.completedAt) {
      const idx = indexOf(ev.completedAt);
      if (idx >= 0) {
        const w = windows[idx]!;
        w.autonomy.completed++;
        if (!ev.hadUserActor) w.autonomy.autonomous++;
        w.repairEfficiency.completedTasks++;
        w.repairEfficiency.totalRepairs += ev.verifyRepairCount + ev.ciRepairCount;
      }
    }
    if (ev.researchSavedAt) {
      const idx = indexOf(ev.researchSavedAt);
      if (idx >= 0) {
        const s = windows[idx]!.criticFirstPass.research;
        s.total++;
        if (!ev.researchBounced) s.firstPass++;
      }
    }
    if (ev.planSavedAt) {
      const idx = indexOf(ev.planSavedAt);
      if (idx >= 0) {
        const s = windows[idx]!.criticFirstPass.plan;
        s.total++;
        if (!ev.planBounced) s.firstPass++;
      }
    }
  }

  // Recurrence: a keyed concern recurs when a CLOSED concern at the same key
  // predates the candidate's window start. Earliest terminal time per key is
  // enough — the candidate itself (createdAt >= window.from) can never match.
  const earliestTerminalByKey = new Map<string, number>();
  for (const c of input.concerns) {
    if (!c.key || !TERMINAL_CONCERN_STATUSES.has(c.status)) continue;
    const t = c.createdAt.getTime();
    const prev = earliestTerminalByKey.get(c.key);
    if (prev === undefined || t < prev) earliestTerminalByKey.set(c.key, t);
  }
  for (const c of input.concerns) {
    if (!c.key) continue; // Keyless concerns are excluded from BOTH numerator and denominator.
    const idx = indexOf(c.createdAt);
    if (idx < 0) continue;
    const w = windows[idx]!;
    w.defectRecurrence.newConcerns++;
    const fromMs = nowMs - (idx + 1) * windowMs;
    const earliest = earliestTerminalByKey.get(c.key);
    if (earliest !== undefined && earliest < fromMs) w.defectRecurrence.recurring++;
  }

  // KB quality is a point-in-time cumulative snapshot at each window's end —
  // a validatedAt later than window.to must not lift past weeks' ratios.
  for (let i = 0; i < windowCount; i++) {
    const toMs = nowMs - i * windowMs;
    const q = windows[i]!.kbQuality;
    for (const kb of input.kbEntries) {
      if (kb.createdAt.getTime() > toMs) continue;
      q.total++;
      if (kb.validatedAt && kb.validatedAt.getTime() <= toMs) q.validated++;
    }
  }

  for (const w of windows) {
    w.autonomy.rate =
      w.autonomy.completed > 0 ? w.autonomy.autonomous / w.autonomy.completed : null;
    const r = w.criticFirstPass.research;
    r.rate = r.total > 0 ? r.firstPass / r.total : null;
    const p = w.criticFirstPass.plan;
    p.rate = p.total > 0 ? p.firstPass / p.total : null;
    w.repairEfficiency.avgPerTask =
      w.repairEfficiency.completedTasks > 0
        ? w.repairEfficiency.totalRepairs / w.repairEfficiency.completedTasks
        : null;
    w.defectRecurrence.rate =
      w.defectRecurrence.newConcerns > 0
        ? w.defectRecurrence.recurring / w.defectRecurrence.newConcerns
        : null;
    w.kbQuality.rate = w.kbQuality.total > 0 ? w.kbQuality.validated / w.kbQuality.total : null;
  }
  return windows;
}
