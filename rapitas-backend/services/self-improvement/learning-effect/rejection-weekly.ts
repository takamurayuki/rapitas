/**
 * learning-effect/rejection-weekly
 *
 * Picks the rejection rows, drops the repeated half of a pair, counts them by
 * kind and week and reconciles the counts. Pure; reading is the script's job.
 */
import { shadowedRows, type PairRow } from '../review-viewpoints/rejection-pair';
import {
  REJECTION_KINDS,
  classifyRejection,
  isTargetRow,
  parseMeta,
  reasonText,
  type RejectionKind,
} from './rejection-kind';

export const DAY_MS = 86_400_000;
const WEEKS = 8;
const WEEK_MS = 7 * DAY_MS;
const SAMPLES = 3;
const SAMPLE_CHARS = 120;

/** A transition as the transitions API returns it. */
export interface RawTransition {
  id: number;
  taskId: number;
  cause: string;
  metadata: unknown;
  createdAt: string;
}

/** One counted rejection. */
export interface Rejection {
  cause: string;
  kind: RejectionKind;
  createdAt: Date;
  text: string;
}

export interface Collected {
  /** Every target row before the as-of time, pairs not yet removed. */
  targets: PairRow[];
  shadowed: Map<number, number>;
  kept: Rejection[];
  firstRecordAt: Date | null;
}

/**
 * Pick the target rows of the whole history and remove repeated ones once, so
 * the weekly table and the before/after comparison count the same way.
 *
 * @param rows - Transitions of every task / 全タスクの遷移
 * @param asOf - Rows at or after this are ignored / 基準時刻
 * @returns Targets, shadowed ids and classified rejections / 対象と分類結果
 */
export function collectRejections(rows: readonly RawTransition[], asOf: Date): Collected {
  const targets: PairRow[] = rows
    .map((r) => ({
      id: r.id,
      taskId: r.taskId,
      cause: r.cause,
      createdAt: new Date(r.createdAt),
      meta: parseMeta(r.metadata),
    }))
    .filter((r) => r.createdAt < asOf && isTargetRow(r.cause, r.meta))
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id - b.id);
  const shadowed = shadowedRows(targets);
  const kept = targets
    .filter((r) => !shadowed.has(r.id))
    .map((r) => ({
      cause: r.cause,
      kind: classifyRejection(r.cause, r.meta),
      createdAt: r.createdAt,
      text: reasonText(r.meta),
    }));
  return { targets, shadowed, kept, firstRecordAt: targets[0]?.createdAt ?? null };
}

/**
 * Fail unless target rows minus removed repeats equals the table total.
 *
 * @param targetCount - Rows counted before classification / 対象行の数
 * @param excludedCount - Repeats removed / 除いた件数
 * @param total - Sum of the table cells / 表の合計
 * @throws When the three do not reconcile / 一致しない場合
 */
export function reconcile(targetCount: number, excludedCount: number, total: number): void {
  if (targetCount - excludedCount !== total) {
    throw new Error(`件数の照合に失敗: 対象行 ${targetCount} - 除外 ${excludedCount} != ${total}`);
  }
}

/**
 * Count the eight weeks before the as-of time by kind.
 *
 * @param collected - Output of collectRejections / 集めた差し戻し
 * @param asOf - End of the last week / 基準時刻
 * @returns Weekly table, reconciliation counts and `other` samples / 週次の表
 * @throws When the counts do not reconcile / 照合できない場合
 */
export function buildWeekly(collected: Collected, asOf: Date) {
  const start = asOf.getTime() - WEEKS * WEEK_MS;
  const weeks = Array.from({ length: WEEKS }, (_, i) => ({
    from: new Date(start + i * WEEK_MS),
    to: new Date(start + (i + 1) * WEEK_MS),
  }));
  const inWindow = (at: Date) => at.getTime() >= start && at < asOf;

  // NOTE: These two are counted apart from the table on purpose — summing the
  // classified rows against themselves would always agree and detect nothing.
  const targetCount = collected.targets.filter((r) => inWindow(r.createdAt)).length;
  const excludedCount = new Set(
    collected.targets
      .filter((r) => inWindow(r.createdAt) && collected.shadowed.has(r.id))
      .map((r) => r.id),
  ).size;

  const counts = Object.fromEntries(
    REJECTION_KINDS.map((k) => [k, new Array<number>(WEEKS).fill(0)]),
  ) as Record<RejectionKind, number[]>;
  const others = new Map<string, { cause: string; count: number; samples: string[] }>();
  for (const r of collected.kept.filter((k) => inWindow(k.createdAt))) {
    const week = Math.floor((r.createdAt.getTime() - start) / WEEK_MS);
    counts[r.kind][week]! += 1;
    if (r.kind !== 'other') continue;
    const entry = others.get(r.cause) ?? { cause: r.cause, count: 0, samples: [] };
    entry.count += 1;
    const sample = r.text.replace(/\s+/g, ' ').slice(0, SAMPLE_CHARS);
    if (sample && entry.samples.length < SAMPLES) entry.samples.push(sample);
    others.set(r.cause, entry);
  }
  const total = Object.values(counts)
    .flat()
    .reduce((a, b) => a + b, 0);
  reconcile(targetCount, excludedCount, total);
  return {
    weeks,
    counts,
    targetCount,
    excludedCount,
    total,
    otherByCause: [...others.values()].sort((a, b) => b.count - a.count),
  };
}
