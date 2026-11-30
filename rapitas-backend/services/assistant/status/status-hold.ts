/**
 * StatusHold
 *
 * Why a task is not moving: held right before implementing because another
 * running task changes the same files, held because an open auto-PR changes
 * them, waiting on a prerequisite, halted, excluded from auto-run or blocked.
 *
 * Reads through {@link StatusSource} only. Not responsible for releasing any
 * hold — that is the person's act, from the confirmation card.
 */
import type { CycleEvent, StatusSource, StatusTask, StatusTransition } from './status-source';

// NOTE: mirrors RECHECK_HELD_CAUSE (auto-run/parallel/recheck/recheck-state.ts);
// imported by value would pull the scheduler graph into ラピ's routes.
export const RECHECK_HELD_CAUSE = 'parallel_recheck_held';

/** The cycle-log events that record an open-PR overlap and its release. */
export const OVERLAP_EVENTS = [
  'task.implement_overlap_hold',
  'task.implement_overlap_holding',
  'task.implement_overlap_released',
  'task.deferred',
] as const;

/**
 * How far back the cycle log is read for an open-PR hold. A live hold
 * re-logs itself every few minutes (`task.implement_overlap_holding`), so a
 * day covers it; the pre-implement hold is read from the whole history.
 */
export const HOLD_LOOKBACK_MS = 24 * 3_600_000;

/** One reason a task is not moving. */
export type HoldReason =
  | { kind: 'recheck'; opponentTaskId: number | null; files: string[] }
  | { kind: 'prOverlap'; prNumbers: number[]; files: string[]; deferred: boolean }
  | { kind: 'overlapMemory' }
  | { kind: 'prerequisite'; tasks: Array<{ id: number; title: string; status: string }> }
  | { kind: 'halt'; reason: string }
  | { kind: 'excluded' }
  | { kind: 'blocked' };

export interface HoldReport {
  reasons: HoldReason[];
  /** True when the PR-overlap half could not be checked. / サイクルログを読めなかった */
  cycleLogUnavailable: boolean;
  /** Reads that failed, by name. / 失敗した読み取り */
  failed: string[];
}

function parseMeta(metadata: string | null): Record<string, unknown> {
  try {
    const v: unknown = JSON.parse(metadata ?? '{}');
    return v && typeof v === 'object' ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

const numbers = (v: unknown): number[] =>
  Array.isArray(v) ? v.filter((n): n is number => typeof n === 'number') : [];
const strings = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((s): s is string => typeof s === 'string') : [];

/**
 * The live pre-implement hold, if the last one was not followed by a move.
 *
 * @param rows - The task's transitions, oldest first / 遷移（古い順）
 * @returns The hold, or null / 有効な保留
 */
export function liveRecheckHold(rows: StatusTransition[]): HoldReason | null {
  const idx = rows.map((r) => r.cause).lastIndexOf(RECHECK_HELD_CAUSE);
  if (idx < 0) return null;
  const held = rows[idx];
  // A later transition into another status means the task moved past it.
  if (rows.slice(idx + 1).some((r) => r.toStatus !== held.toStatus)) return null;
  const m = parseMeta(held.metadata);
  return {
    kind: 'recheck',
    opponentTaskId: typeof m.opponentTaskId === 'number' ? m.opponentTaskId : null,
    files: strings(m.files),
  };
}

/**
 * The live open-PR overlap from the cycle log: the latest hold or deferral
 * that no release followed.
 *
 * @param events - Cycle events of any task, oldest first / サイクルログのイベント
 * @param taskId - The task / タスクID
 * @returns The overlap, or null / 有効な重なり
 */
export function livePrOverlap(events: CycleEvent[], taskId: number): HoldReason | null {
  const mine = events
    .filter((e) => e.task === taskId)
    .sort((a, b) => Date.parse(a.t) - Date.parse(b.t));
  let live: HoldReason | null = null;
  for (const e of mine) {
    if (e.evt === 'task.implement_overlap_released') live = null;
    else if (e.evt === 'task.deferred' && e.cause === 'scope_overlap') {
      live = {
        kind: 'prOverlap',
        prNumbers: numbers(e.prNumbers),
        files: strings(e.files),
        deferred: true,
      };
    } else if (
      e.evt === 'task.implement_overlap_hold' ||
      e.evt === 'task.implement_overlap_holding'
    ) {
      live = {
        kind: 'prOverlap',
        prNumbers: numbers(e.prs),
        files: strings(e.files),
        deferred: false,
      };
    }
  }
  return live;
}

/**
 * Every reason a task is not moving.
 *
 * @param source - Where to read from / 読み取り元
 * @param task - The task / 対象タスク
 * @param events - Cycle events read once by the caller (null = unreadable) / 読み取り済みのイベント
 * @returns The reasons and what could not be checked / 保留の理由
 */
export async function describeHolds(
  source: StatusSource,
  task: StatusTask,
  events: CycleEvent[] | null,
): Promise<HoldReport> {
  const reasons: HoldReason[] = [];
  const failed: string[] = [];
  try {
    // NOTE: the task's whole history, not the last 24 hours: the hold is
    // written once per signature (recheck-hold.ts) and stays live for as long
    // as nothing moves the task, so a lookback hid long holds (verify R2).
    const rows = await source.listTransitions({ since: new Date(0), taskId: task.id });
    const recheck = liveRecheckHold(rows);
    if (recheck) reasons.push(recheck);
  } catch {
    failed.push('transitions');
  }

  const pr = events ? livePrOverlap(events, task.id) : null;
  if (pr) reasons.push(pr);
  else if (await source.isOverlapHeld(task.id).catch(() => false))
    reasons.push({ kind: 'overlapMemory' });

  try {
    const open = await source.openPrerequisites(task.id);
    if (open.length > 0) reasons.push({ kind: 'prerequisite', tasks: open });
  } catch {
    failed.push('prerequisites');
  }

  if (task.haltReason) reasons.push({ kind: 'halt', reason: task.haltReason });
  if (task.autoRunExcluded) reasons.push({ kind: 'excluded' });
  if (task.status === 'blocked') reasons.push({ kind: 'blocked' });
  return { reasons, cycleLogUnavailable: events === null, failed };
}

/** Read names as the answer shows them. */
const FAILED_READ: Record<string, string> = { transitions: '遷移', prerequisites: '依存' };

/**
 * A failed read of one task's holds, as a note.
 *
 * @param taskId - The task / タスクID
 * @param read - Which read failed / 失敗した読み取り
 * @returns The note / 注記
 */
export function failedReadNote(taskId: number, read: string): string {
  return `#${taskId}: ${FAILED_READ[read] ?? read}の取得に失敗しました（保留の理由は未確認）`;
}

const list = (files: string[]) =>
  files.length === 0
    ? '（ファイルの記録なし）'
    : files.slice(0, 5).join('、') + (files.length > 5 ? ` ほか${files.length - 5}件` : '');

/**
 * One reason as a sentence.
 *
 * @param r - The reason / 理由
 * @returns The sentence / 文
 */
export function holdLine(r: HoldReason): string {
  switch (r.kind) {
    case 'recheck':
      return `実装直前の保留: ${r.opponentTaskId ? `#${r.opponentTaskId} と重なり` : '他のタスクと重なり'}（${list(r.files)}）`;
    case 'prOverlap':
      return `${r.deferred ? '選定で見送り' : '実装の保留'}: 開いている PR ${r.prNumbers.map((n) => `PR #${n}`).join('、') || '(番号なし)'} と重なり（${list(r.files)}）`;
    case 'overlapMemory':
      return '実装の保留: 開いている PR と重なっています（ファイルはログに未記録）';
    case 'prerequisite':
      return `依存待ち: ${r.tasks.map((t) => `#${t.id} ${t.title}（${t.status}）`).join('、')}`;
    case 'halt':
      return `停止中: ${r.reason}`;
    case 'excluded':
      return '自動実行の対象から除外されています';
    case 'blocked':
      return 'blocked になっています';
  }
}
