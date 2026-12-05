/**
 * task-split-section
 *
 * The daily report's "task split" section (task 1616): how many tasks the
 * task-fit judge split, which follow-ups it filed, and why the rest were kept
 * whole — read from the `task_fit_*` WorkflowTransition rows. Appended AFTER
 * the AI polish so the counts are never rewritten and the free-text reasons
 * never reach the aux-AI prompt. Not responsible for recording the rows.
 */
import { prisma } from '../../config/database';
import { createLogger } from '../../config/logger';

const log = createLogger('reporting:task-split');

/**
 * Causes written by task-fit (`TASK_FIT_CAUSES`). Kept as literals so the
 * report does not pull in the workflow module graph; a test pins the match.
 */
export const TASK_SPLIT_CAUSES = [
  'task_fit_judged',
  'task_fit_split_applied',
  'task_fit_split_failed',
  'task_fit_split_declined',
];

/** One transition row as read for the section. */
export interface RawTaskSplitTransition {
  taskId: number;
  cause: string;
  /** JSON string (transition-recorder) or an already-parsed object. */
  metadata: unknown;
  createdAt?: Date;
}

/** Tasks kept whole for one reason (`reason: null` = no reason recorded). */
export interface TaskKeptGroup {
  reason: string | null;
  taskIds: number[];
  /** Up to three table-safe excerpts of `keepReasonText`. */
  texts: string[];
}

/** Window summary of split judgements, one classification per task. */
export interface TaskSplitSummary {
  splitTaskIds: number[];
  followUpTaskIds: number[];
  kept: TaskKeptGroup[];
  failedTaskIds: number[];
  /** Below the split threshold (`result=passed`). */
  passed: number;
  /** Old path without declared purposes (`stopped` / `adopted` / `unjudged`). */
  legacy: number;
  /** Waiting for an answer with no later split in the window. */
  deferred: number;
  /** Anything else, incl. `result=split` whose split row is outside the window. */
  other: number;
}

const KEEP_REASON_ORDER = [
  'split_child',
  'already_split',
  'indivisible',
  'mechanical',
  'single_purpose_large',
];
const KEEP_REASON_LABEL: Record<string, string> = {
  split_child: '分割済みの後続タスク',
  already_split: '既に分割済み',
  indivisible: '分けられない',
  mechanical: '機械的な一括変更',
  single_purpose_large: '目的は1つで大きい',
};
const LEGACY_RESULTS = new Set(['stopped', 'adopted', 'unjudged']);
const MAX_TEXTS = 3;
const MAX_TEXT_CHARS = 60;
const MAX_LISTED_IDS = 20;

function parseMeta(raw: unknown): Record<string, unknown> {
  let value = raw;
  if (typeof raw === 'string') {
    try {
      value = JSON.parse(raw);
    } catch {
      return {};
    }
  }
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);

function followUpsOf(meta: Record<string, unknown>): number[] {
  const ids = meta.followUpTaskIds;
  return Array.isArray(ids) ? ids.filter((n): n is number => Number.isSafeInteger(n)) : [];
}

// One line and capped; `\` and `|` are escaped later at render time so the cut
// can never split an escape sequence.
function excerpt(text: string): string {
  const chars = [...text.replace(/\s+/g, ' ').trim()];
  return chars.length > MAX_TEXT_CHARS
    ? `${chars.slice(0, MAX_TEXT_CHARS).join('')}…`
    : chars.join('');
}

const sortNum = (ids: Iterable<number>) => [...new Set(ids)].sort((a, b) => a - b);

function reasonRank(reason: string | null): [number, string] {
  if (reason === null) return [KEEP_REASON_ORDER.length + 1, ''];
  const i = KEEP_REASON_ORDER.indexOf(reason);
  return [i === -1 ? KEEP_REASON_ORDER.length : i, reason];
}

/**
 * Classify the window's rows: a split row wins, then a failure, else the
 * task's latest judgement — so no task is counted in two places.
 *
 * @param rows - Transition rows, or null when the lookup failed / 遷移の行
 * @returns Summary, or null for a failed lookup / 集計（取得失敗は null）
 */
export function summarizeTaskSplits(
  rows: RawTaskSplitTransition[] | null,
): TaskSplitSummary | null {
  if (!rows) return null;
  const ordered = [...rows].sort(
    (a, b) => (a.createdAt?.getTime() ?? 0) - (b.createdAt?.getTime() ?? 0),
  );
  const split = new Set<number>();
  const failedRow = new Set<number>();
  const followUps = new Set<number>();
  const latest = new Map<number, Record<string, unknown>>();
  for (const row of ordered) {
    if (row.cause === 'task_fit_split_applied') {
      split.add(row.taskId);
      for (const id of followUpsOf(parseMeta(row.metadata))) followUps.add(id);
    } else if (row.cause === 'task_fit_split_failed') {
      failedRow.add(row.taskId);
    } else if (row.cause === 'task_fit_judged') {
      latest.set(row.taskId, parseMeta(row.metadata));
    }
  }

  const s: TaskSplitSummary = {
    splitTaskIds: sortNum(split),
    followUpTaskIds: sortNum(followUps),
    kept: [],
    failedTaskIds: [],
    passed: 0,
    legacy: 0,
    deferred: 0,
    other: 0,
  };
  const kept = new Map<string | null, TaskKeptGroup>();
  const failed: number[] = [];
  const taskIds = sortNum([...failedRow, ...latest.keys()]);
  for (const taskId of taskIds) {
    if (split.has(taskId)) continue;
    const meta = latest.get(taskId);
    const result = meta ? str(meta.result) : null;
    if (failedRow.has(taskId) || result === 'split_failed') {
      failed.push(taskId);
    } else if (result === 'kept') {
      const reason = str(meta?.keepReason);
      const group = kept.get(reason) ?? { reason, taskIds: [], texts: [] };
      group.taskIds.push(taskId);
      const text = str(meta?.keepReasonText);
      if (text && group.texts.length < MAX_TEXTS) group.texts.push(excerpt(text));
      kept.set(reason, group);
    } else if (result === 'passed') s.passed++;
    else if (result && LEGACY_RESULTS.has(result)) s.legacy++;
    else if (result === 'deferred') s.deferred++;
    else s.other++;
  }
  s.failedTaskIds = failed;
  s.kept = [...kept.values()].sort((a, b) => {
    const [ra, ka] = reasonRank(a.reason);
    const [rb, kb] = reasonRank(b.reason);
    return ra - rb || ka.localeCompare(kb);
  });
  return s;
}

function idList(ids: number[]): string {
  const shown = ids
    .slice(0, MAX_LISTED_IDS)
    .map((id) => `#${id}`)
    .join('、');
  return ids.length > MAX_LISTED_IDS ? `${shown} ほか ${ids.length - MAX_LISTED_IDS}件` : shown;
}

const cell = (text: string) => text.replace(/\\/g, '\\\\').replace(/\|/g, '\\|');
const row = (cells: Array<string | number>) => `| ${cells.join(' | ')} |`;
const countWithIds = (ids: number[]) =>
  `${ids.length}件${ids.length > 0 ? `（${idList(ids)}）` : ''}`;

function reasonLabel(reason: string | null): string {
  if (reason === null) return '理由の記録なし';
  const label = KEEP_REASON_LABEL[reason];
  return cell(label ? `${label}（${reason}）` : reason);
}

const HEAD = '## タスクの分割';
const NOTE = '人の回答による見送り（分けずに進める）は記録がないため含みません。';

/**
 * Render the section.
 *
 * @param s - Summary, or null when the lookup failed / 集計
 * @returns Markdown section / Markdown の節
 */
export function formatTaskSplitSection(s: TaskSplitSummary | null): string {
  if (!s) return `${HEAD}\n\n${NOTE}\n\n分割の記録を取得できませんでした。`;
  const lines = [HEAD, '', NOTE, ''];
  const keptCount = s.kept.reduce((n, g) => n + g.taskIds.length, 0);
  const total =
    s.splitTaskIds.length +
    keptCount +
    s.failedTaskIds.length +
    s.passed +
    s.legacy +
    s.deferred +
    s.other;
  if (total === 0) {
    lines.push('分割の判定はありませんでした。');
    return lines.join('\n');
  }
  lines.push(
    `分割した元タスク ${countWithIds(s.splitTaskIds)}、起票した後続タスク ${countWithIds(s.followUpTaskIds)}。`,
  );
  if (s.kept.length > 0) {
    lines.push(
      '',
      '### 分けなかった理由',
      '',
      row(['理由', '件数', 'タスク', '説明']),
      row(['---', '---', '---', '---']),
    );
    for (const g of s.kept) {
      const texts = g.texts.length > 0 ? g.texts.map(cell).join(' / ') : '—';
      lines.push(row([reasonLabel(g.reason), g.taskIds.length, idList(g.taskIds), texts]));
    }
  }
  const counts: Array<[string, number, string]> = [
    ['分割の失敗', s.failedTaskIds.length, countWithIds(s.failedTaskIds)],
    ['閾値未満', s.passed, `${s.passed}件`],
    ['目的の申告がない旧経路', s.legacy, `${s.legacy}件`],
    ['回答待ち', s.deferred, `${s.deferred}件`],
    ['その他', s.other, `${s.other}件`],
  ];
  const shown = counts.filter(([, n]) => n > 0);
  if (shown.length > 0) {
    lines.push('');
    for (const [label, , text] of shown) lines.push(`- ${label}: ${text}`);
  }
  return lines.join('\n');
}

/**
 * Append the section to a (possibly AI-polished) report body.
 *
 * @param body - Report Markdown / レポート本文
 * @param s - Summary or null / 集計
 * @returns Body plus the section / 節を足した本文
 */
export function appendTaskSplitSection(body: string, s: TaskSplitSummary | null): string {
  return `${body.trimEnd()}\n\n${formatTaskSplitSection(s)}`;
}

/**
 * Read and summarize the window's split rows; null (never a throw) when the
 * lookup fails, so the daily report still ships.
 *
 * @param since - Window start / 窓の開始
 * @param until - Window end / 窓の終了
 * @returns Summary or null / 集計
 */
export async function loadTaskSplitSummary(
  since: Date,
  until: Date,
): Promise<TaskSplitSummary | null> {
  try {
    const rows = await prisma.workflowTransition.findMany({
      where: { cause: { in: TASK_SPLIT_CAUSES }, createdAt: { gte: since, lte: until } },
      select: { taskId: true, cause: true, metadata: true, createdAt: true },
      orderBy: { createdAt: 'asc' },
    });
    return summarizeTaskSplits(rows);
  } catch (err) {
    log.warn({ err }, '[daily-report] Task split lookup failed');
    return null;
  }
}
