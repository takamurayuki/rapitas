/**
 * bounce-weekly-from-get
 *
 * Builds one week's bounce report from the running backend with GET only and
 * prints it as Markdown. Any failed or partial read throws. Imports no Prisma
 * or database config, and stores nothing.
 *
 * Usage: bun run scripts/analysis/bounce-weekly/bounce-weekly-from-get.ts --week 2026-11-30
 */
import type { ReportTask } from '../../../services/reporting/bounce-weekly/improvement-catalog';
import type { ImprovementResult } from '../../../services/reporting/bounce-weekly/improvement-effect';
import type { MetricInput } from '../../../services/reporting/bounce-weekly/improvement-metrics';
import { parseWeekStart } from '../../../services/reporting/bounce-weekly/week-window';
import type { ReportRow } from '../../../services/reporting/bounce-weekly/weekly-bounce-table';
import {
  buildWeeklyReport,
  type WeeklyReport,
} from '../../../services/reporting/bounce-weekly/weekly-report-core';

type FetchLike = (url: string) => Promise<Response>;
type Obj = Record<string, unknown>;

const DEFAULT_BASE = 'http://127.0.0.1:3001';
const TIMEOUT_MS = 60_000;
const VERDICT_LABELS: Record<ImprovementResult['verdict'], string> = {
  effective: '効いた',
  no_change: '変化なし',
  worse: '悪化',
  inseparable: '切り分けできない',
  measuring: '測定中',
  unavailable: '未取得',
};

const timedFetch: FetchLike = (url) => fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });

async function getJson(base: string, path: string, fetchFn: FetchLike): Promise<unknown> {
  const response = await fetchFn(`${base}${path}`);
  if (!response.ok) throw new Error(`GET ${path} failed with HTTP ${response.status}`);
  return response.json();
}

function date(value: unknown, path: string): Date | null {
  if (value === null) return null;
  const parsed = new Date(typeof value === 'string' ? value : Number.NaN);
  if (Number.isNaN(parsed.getTime())) throw new Error(`GET ${path}: unreadable date`);
  return parsed;
}

async function fetchTasks(base: string, fetchFn: FetchLike): Promise<ReportTask[]> {
  const list = await getJson(base, '/tasks', fetchFn);
  if (!Array.isArray(list)) throw new Error('GET /tasks: not an array');
  const tasks = new Map<number, ReportTask>();
  const walk = (node: Obj) => {
    if (typeof node.id !== 'number' || typeof node.labels !== 'string') {
      throw new Error('GET /tasks: task without id or labels');
    }
    tasks.set(node.id, {
      id: node.id,
      title: String(node.title ?? ''),
      labels: node.labels,
      startedAt: date(node.startedAt ?? null, '/tasks'),
      completedAt: date(node.completedAt ?? null, '/tasks'),
    });
    if (Array.isArray(node.subtasks)) (node.subtasks as Obj[]).forEach(walk);
  };
  (list as Obj[]).forEach(walk);
  return [...tasks.values()].sort((a, b) => a.id - b.id);
}

async function fetchRows(base: string, taskId: number, fetchFn: FetchLike): Promise<ReportRow[]> {
  const path = `/workflow/tasks/${taskId}/transitions`;
  const body = (await getJson(base, path, fetchFn)) as Obj;
  const rows = body?.transitions;
  if (body?.success !== true || !Array.isArray(rows) || body.count !== rows.length) {
    throw new Error(`GET ${path}: unsuccessful or incomplete response`);
  }
  return (rows as Obj[]).map((r) => {
    const createdAt = date(r.createdAt, path);
    if (typeof r.id !== 'number' || typeof r.cause !== 'string' || !createdAt) {
      throw new Error(`GET ${path}: row without id, cause or createdAt`);
    }
    return {
      id: r.id,
      taskId,
      cause: r.cause,
      createdAt,
      fromStatus: (r.fromStatus as string | null) ?? null,
      toStatus: (r.toStatus as string | null) ?? null,
      meta: (r.metadata && typeof r.metadata === 'object' ? r.metadata : {}) as Obj,
    };
  });
}

/**
 * Read every task and its transitions. The cycle log has no GET, so refusals
 * are unavailable.
 *
 * @param base - Backend origin / バックエンドの起点
 * @param fetchFn - GET implementation / 取得関数
 * @returns Records for the report / 記録
 * @throws When any request fails or is incomplete / 取得が失敗または不完全な場合
 */
export async function loadSource(base: string, fetchFn: FetchLike): Promise<MetricInput> {
  const tasks = await fetchTasks(base, fetchFn);
  const rows: ReportRow[] = [];
  for (const task of tasks) rows.push(...(await fetchRows(base, task.id, fetchFn)));
  const recordStartAt = rows.reduce<Date | null>(
    (oldest, r) => (!oldest || r.createdAt < oldest ? r.createdAt : oldest),
    null,
  );
  return { rows, tasks, recordStartAt, deferrals: null, loggedDays: new Set() };
}

const num = (v: number | null | undefined) =>
  v === null || v === undefined ? '-' : String(Math.round(v * 100) / 100);

/** One side of a comparison: "count/completed", or the median for lead time. */
function side(metric: string, v: ImprovementResult['before']): string {
  if (metric === 'parallel_deferred' && (!v || v.count === null)) return '未取得';
  if (!v) return '-';
  if (metric === 'lead_time') return v.value === null ? '未取得' : `${num(v.value / 3_600_000)}h`;
  return v.count === null ? '未取得' : `${v.count}/${v.completed}`;
}

/**
 * Markdown tables of a report.
 *
 * @param report - Weekly report / 週次レポート
 * @returns Markdown / 表
 */
export function renderReport(report: WeeklyReport): string {
  const t = report.table;
  const total = t.total > 0 ? '100.0%' : '-';
  const results = Object.values(report.improvements.byVerdict).flat();
  const lines = [
    `## ${report.week} の週`,
    '',
    '| 群 | 件数 | 割合 | 前週差 | 前4週平均差 |',
    '| --- | ---: | ---: | ---: | ---: |',
    ...t.groups.map(
      (g) =>
        `| ${g.label} | ${g.count} | ${g.share === null ? '-' : `${(g.share * 100).toFixed(1)}%`} | ${num(g.diffPreviousWeek)} | ${num(g.diffFourWeekAverage)} |`,
    ),
    `| 合計 | ${t.total} | ${total} | ${num(t.diffPreviousWeek)} | ${num(t.diffFourWeekAverage)} |`,
    '',
    `完了 ${t.completedTasks} 件、完了あたり ${num(t.bouncesPerCompletion)} 件、前4週で使えた週 ${t.averagedWeeks}`,
    `見送り: passed ${t.followUps.passed} / stopped ${t.followUps.stopped} / other ${t.followUps.other}`,
    `人の上書きで変わった件数: ${t.overridden.count}`,
    '',
    `未分類 ${t.unclassified.count} 件の例:`,
    ...t.unclassified.examples.map((e) => `- #${e.transitionId}（${e.taskId}）${e.text}`),
    '',
    `改善タスクの判定: ${results.length}件`,
    '',
    '| タスク | 指標 | 判定 | 前 | 後 | マージ日時 | 重なる相手 |',
    '| --- | --- | --- | --- | --- | --- | --- |',
    ...results.map(
      (r) =>
        `| ${r.taskId} | ${r.metric} | ${VERDICT_LABELS[r.verdict]} | ${side(r.metric, r.before)} | ${side(r.metric, r.after)} | ${r.mergedAt ?? '-'}${r.mergedAtSource === 'completed_at' ? '（completedAt で代用）' : ''} | ${r.confounders.map((c) => c.taskId).join(' ') || '-'} |`,
    ),
    '',
    `狙いの数字が未設定: ${report.improvements.unset.map((u) => u.taskId).join(' ') || 'なし'}`,
    ...report.improvements.unavailableMeasures.map(
      (m) => `- ${m.taskId} ${m.measureName}: ${m.reason}`,
    ),
    '',
    ...report.notes.map((n) => `- ${n}`),
  ];
  return lines.join('\n');
}

/**
 * Run the script.
 *
 * @param argv - `--week YYYY-MM-DD` and optional `--base URL` / 引数
 * @param fetchFn - GET implementation / 取得関数
 * @returns Markdown report / 出力
 * @throws On a bad week or any failed read / 引数や取得の失敗
 */
export async function runFromGet(argv: string[], fetchFn: FetchLike): Promise<string> {
  const arg = (name: string) => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const week = parseWeekStart(arg('--week'));
  if (!week) throw new Error('--week must be a Monday (YYYY-MM-DD)');
  const source = await loadSource(arg('--base') ?? DEFAULT_BASE, fetchFn);
  return renderReport(buildWeeklyReport(week, source));
}

if (import.meta.main) {
  runFromGet(process.argv.slice(2), timedFetch)
    .then((output) => process.stdout.write(`${output}\n`))
    .catch((err: unknown) => {
      process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(1);
    });
}
