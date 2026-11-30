/**
 * self-review-panel-section
 *
 * The daily report's section on what the self-review panel is worth (task 1634):
 * verifier bounces, findings fixed during implementation and findings the
 * bundling model dropped. Everything is derived from records already written;
 * not responsible for writing them.
 */
import { prisma } from '../../config/database';
import { createLogger } from '../../config/logger';

const log = createLogger('reporting:self-review-panel');

// NOTE: Kept as strings so the report does not load the workflow modules; the
// section test writes its fixtures with the writers' constants to pin them.
const FINISHED = 'self_review_panel_finished';
const RESOLUTION = 'self_review_panel_resolution';
const SELF_CHECK = 'self_check_recorded';
const PANEL_PREFIX = 'self-review-panel-';
const CHECK_PREFIX = 'self-check-';

/** The counts shown in the report. */
export interface SelfReviewPanelSummary {
  verifyBounces: number;
  bouncedTasks: number;
  fixedFindings: number;
  fixedTasks: number;
  droppedByAggregator: number;
  droppedByEvidence: number;
  panelRuns: number;
  aggregationFailed: number;
  otherFailed: number;
  unreadable: number;
}

/** One TimelineEvent row as read here. */
export interface RawPanelEvent {
  id: number;
  correlationId: string | null;
  payload: string;
  createdAt: Date;
}

/** Rows one summary is made of. */
export interface RawSelfReviewPanelRows {
  /** verify_repair transitions inside the window. */
  bounces: Array<{ taskId: number }>;
  /** Panel results inside the window. */
  finished: RawPanelEvent[];
  /** Whole resolution history of the tasks that changed inside the window. */
  resolutions: RawPanelEvent[];
  /** Whole self-check history of the same tasks. */
  checks: RawPanelEvent[];
}

function parsePayload(row: RawPanelEvent): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(row.payload);
    return value && typeof value === 'object' ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const isStrings = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every((s) => typeof s === 'string');
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/**
 * Count the window's effect of the panel. A finding counts as fixed when it is
 * resolved at `until`, was not resolved before `since` and was never dismissed.
 *
 * @param rows - Rows, or null when a lookup failed / 行
 * @param since - Window start (inclusive) / 窓の開始
 * @param until - Window end (inclusive) / 窓の終了
 * @returns Summary, or null for a failed lookup / 集計（取得失敗は null）
 */
export function summarizeSelfReviewPanel(
  rows: RawSelfReviewPanelRows | null,
  since: Date,
  until: Date,
): SelfReviewPanelSummary | null {
  if (!rows) return null;
  const s: SelfReviewPanelSummary = {
    verifyBounces: rows.bounces.length,
    bouncedTasks: new Set(rows.bounces.map((b) => b.taskId)).size,
    fixedFindings: 0,
    fixedTasks: 0,
    droppedByAggregator: 0,
    droppedByEvidence: 0,
    panelRuns: 0,
    aggregationFailed: 0,
    otherFailed: 0,
    unreadable: 0,
  };

  for (const row of rows.finished) {
    const p = parsePayload(row);
    const status = p?.status;
    const stats = (p?.stats ?? {}) as Record<string, unknown>;
    const dropped = stats.droppedByAggregator;
    const byEvidence = stats.droppedByEvidence;
    if (
      typeof status !== 'string' ||
      (status === 'ok' && !(isCount(dropped) && isCount(byEvidence)))
    ) {
      s.unreadable++;
      continue;
    }
    s.panelRuns++;
    // NOTE: A failed bundling records every candidate as dropped by the
    // aggregator, so only `ok` runs are summed.
    if (status === 'ok') {
      s.droppedByAggregator += dropped as number;
      s.droppedByEvidence += byEvidence as number;
    } else if (status === 'aggregation_failed') s.aggregationFailed++;
    else s.otherFailed++;
  }

  // Dismissals accumulate over every record: a resolved finding is no longer in
  // later self-check bodies, so the newest record alone would miss it.
  const dismissed = new Map<string, Set<string>>();
  for (const row of rows.checks) {
    if (row.createdAt > until) continue;
    const list = parsePayload(row)?.dismissals;
    if (!Array.isArray(list)) {
      s.unreadable++;
      continue;
    }
    const taskId = (row.correlationId ?? '').slice(CHECK_PREFIX.length);
    const keys = dismissed.get(taskId) ?? new Set<string>();
    for (const d of list as Array<{ key?: unknown } | null>) {
      if (typeof d?.key === 'string') keys.add(d.key);
    }
    dismissed.set(taskId, keys);
  }

  // Rows are written only on change, so the newest one up to a time is the state.
  const before = new Map<string, string[]>();
  const atEnd = new Map<string, string[]>();
  const ordered = [...rows.resolutions].sort(
    (a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id - b.id,
  );
  for (const row of ordered) {
    if (row.createdAt > until) continue;
    const keys = parsePayload(row)?.resolvedKeys;
    if (!isStrings(keys)) {
      s.unreadable++;
      continue;
    }
    const taskId = (row.correlationId ?? '').slice(PANEL_PREFIX.length);
    atEnd.set(taskId, keys);
    if (row.createdAt < since) before.set(taskId, keys);
  }
  for (const [taskId, keys] of atEnd) {
    const old = new Set(before.get(taskId) ?? []);
    const rejected = dismissed.get(taskId);
    const fixed = new Set(keys.filter((k) => !old.has(k) && !rejected?.has(k)));
    if (fixed.size === 0) continue;
    s.fixedFindings += fixed.size;
    s.fixedTasks++;
  }
  return s;
}

const HEAD = '## 自己レビューのパネルの効き目';
const NOTE =
  '解消は、指摘されたファイルがパネル実行時から変わったことで判定します。検証の差し戻し後の修正や無関係な変更も含みます。';

/**
 * Render the section.
 *
 * @param s - Summary, or null when the lookup failed / 集計
 * @returns Markdown section / Markdown の節
 */
export function formatSelfReviewPanelSection(s: SelfReviewPanelSummary | null): string {
  if (!s) return `${HEAD}\n\nパネルの記録を取得できませんでした。`;
  const rows: Array<[string, string]> = [
    ['検証の差し戻し', `${s.verifyBounces}回（${s.bouncedTasks}タスク）`],
    [
      '実装の段階で直した欠陥（この24時間に新しく解消）',
      `${s.fixedFindings}件（${s.fixedTasks}タスク）`,
    ],
    ['束ねるモデルが落とした指摘（重複の統合は含めない）', `${s.droppedByAggregator}件`],
    ['根拠の確認で脱落した指摘', `${s.droppedByEvidence}件`],
    ['パネルの実行', `${s.panelRuns}回`],
    ['うち束ね失敗', `${s.aggregationFailed}回`],
    ['うちその他の失敗', `${s.otherFailed}回`],
  ];
  const lines = [
    HEAD,
    '',
    '| 項目 | 件数 |',
    '| --- | --- |',
    ...rows.map(([label, value]) => `| ${label} | ${value} |`),
    '',
    NOTE,
  ];
  if (s.unreadable > 0) lines.push(`読めない記録 ${s.unreadable}件は数えていません。`);
  return lines.join('\n');
}

/**
 * Append the section to a (possibly AI-polished) report body.
 *
 * @param body - Report Markdown / レポート本文
 * @param s - Summary or null / 集計
 * @returns Body plus the section / 節を足した本文
 */
export function appendSelfReviewPanelSection(
  body: string,
  s: SelfReviewPanelSummary | null,
): string {
  return `${body.trimEnd()}\n\n${formatSelfReviewPanelSection(s)}`;
}

const SELECT = { id: true, correlationId: true, payload: true, createdAt: true } as const;
const ORDER = [{ createdAt: 'asc' as const }, { id: 'asc' as const }];

/**
 * Read and summarize the window; null (never a throw) when a lookup fails, so
 * the daily report still ships.
 *
 * @param since - Window start / 窓の開始
 * @param until - Window end / 窓の終了
 * @returns Summary or null / 集計
 */
export async function loadSelfReviewPanelSummary(
  since: Date,
  until: Date,
): Promise<SelfReviewPanelSummary | null> {
  try {
    const window = { gte: since, lte: until };
    const bounces = await prisma.workflowTransition.findMany({
      where: { cause: 'verify_repair', createdAt: window },
      select: { taskId: true },
    });
    // NOTE: prisma directly, not queryEvents — that one caps at 50 rows and
    // throws on a single broken payload.
    const events = (
      eventType: string,
      createdAt: { gte?: Date; lte: Date },
      ids?: string[],
    ): Promise<RawPanelEvent[]> =>
      prisma.timelineEvent.findMany({
        where: { eventType, createdAt, ...(ids ? { correlationId: { in: ids } } : {}) },
        select: SELECT,
        orderBy: ORDER,
      });
    const finished = await events(FINISHED, window);
    const changed = await events(RESOLUTION, window);
    const ids = [...new Set(changed.flatMap((r) => r.correlationId ?? []))];
    let resolutions: RawPanelEvent[] = [];
    let checks: RawPanelEvent[] = [];
    if (ids.length > 0) {
      resolutions = await events(RESOLUTION, { lte: until }, ids);
      const checkIds = ids.map((id) => CHECK_PREFIX + id.slice(PANEL_PREFIX.length));
      checks = await events(SELF_CHECK, { lte: until }, checkIds);
    }
    return summarizeSelfReviewPanel({ bounces, finished, resolutions, checks }, since, until);
  } catch (err) {
    log.warn({ err }, '[daily-report] Self-review panel lookup failed');
    return null;
  }
}
