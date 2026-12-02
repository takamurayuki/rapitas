/**
 * watch-metrics-section
 *
 * The daily report's "watch numbers" section (task 1651): the fixed numbers for
 * the last and the previous 24h, with a mark after three worse days in a row.
 * Appended after the AI polish so the numbers are never rewritten.
 */
import { createLogger } from '../../../config/logger';
import { BOUNCE_CAUSES } from '../../self-improvement/loop-metrics';
import {
  CI_CAUSES,
  loadCiRedSummary,
  type CiCause,
  type CiMetricsDeps,
  type CiRedSummary,
} from './watch-metrics-ci';
import { createGhCiDeps } from './watch-metrics-ci-gh';
import {
  loadBounces,
  loadCompleted,
  loadHumanWait,
  loadJury,
  loadManualOperations,
  type BounceSummary,
  type HumanWaitSummary,
  type JurySummary,
  type ManualGroup,
  type ManualSummary,
} from './watch-metrics-db';
import { isWorsening, type Series, type WorseDirection } from './watch-metrics-trend';

const log = createLogger('reporting:watch-metrics');

/** All sources; null means that lookup failed. */
export interface WatchMetrics {
  completed: Series | null;
  bounces: BounceSummary | null;
  humanWait: HumanWaitSummary | null;
  ci: CiRedSummary | null;
  manual: ManualSummary | null;
  jury: JurySummary | null;
}

async function safe<T>(label: string, fn: () => Promise<T>): Promise<T | null> {
  try {
    return await fn();
  } catch (err) {
    log.warn({ err, metric: label }, '[daily-report] Watch metric lookup failed');
    return null;
  }
}

/**
 * Read every number. Each lookup fails on its own; never throws.
 *
 * @param now - Anchor time / 基準時刻
 * @param options.ciDeps - gh access (tests) / gh の呼び出し
 * @returns Metrics / 集計
 */
export async function loadWatchMetrics(
  now: Date,
  options: { ciDeps?: CiMetricsDeps } = {},
): Promise<WatchMetrics> {
  return {
    completed: await safe('completed', () => loadCompleted(now)),
    bounces: await safe('bounces', () => loadBounces(now)),
    humanWait: await safe('humanWait', () => loadHumanWait(now)),
    manual: await safe('manual', () => loadManualOperations(now)),
    jury: await safe('jury', () => loadJury(now)),
    ci: await safe('ci', () => loadCiRedSummary(options.ciDeps ?? createGhCiDeps(), now)),
  };
}

const FAILED = '取得できず';
const MARK = '3日連続で悪化（見直し候補）';

const MANUAL_LABELS: Record<ManualGroup, string> = {
  answer: '質問への回答',
  fix: '状態の手直し',
  plan: '計画の修正・承認・上書き',
  retry: '再試行・停止',
};

const CAUSE_LABELS: Record<CiCause, string> = {
  agent: 'エージェントの PR',
  direct: '直接のコミット',
  environment: '環境（揺らぐテストなど）',
  supervisor: '監督の PR',
  unknown: '判定できず',
};

const hours = (ms: number) => `${(ms / 3_600_000).toFixed(1)}時間`;

/** One row of the main table: the two shown cells and the mark. */
function metricRow(
  label: string,
  series: Array<number | null> | null,
  direction: WorseDirection,
  cell: (i: number) => string,
): string {
  const mark = series && isWorsening(series, direction) ? MARK : '';
  return `| ${label} | ${cell(0)} | ${cell(1)} | ${mark} |`;
}

function mainRows(m: WatchMetrics): string[] {
  const { completed, bounces, humanWait, ci, manual, jury } = m;
  const perCompletion =
    completed && bounces ? completed.map((n, i) => (n > 0 ? bounces.total[i]! / n : null)) : null;
  const failRate = jury ? jury.judged.map((n, i) => (n > 0 ? jury.fail[i]! / n : null)) : null;
  return [
    metricRow('完了の件数', completed, 'down', (i) => (completed ? `${completed[i]}件` : FAILED)),
    metricRow('完了1件あたりの差し戻し', perCompletion, 'up', (i) => {
      if (!bounces) return FAILED;
      const count = `差し戻し${bounces.total[i]}件`;
      if (!completed) return `${FAILED}（${count}）`;
      const ratio = perCompletion![i];
      return ratio == null ? `算出できず（${count}）` : `${ratio.toFixed(2)}件（${count}）`;
    }),
    metricRow('人の判断待ち', humanWait?.ms ?? null, 'up', (i) =>
      humanWait ? `${hours(humanWait.ms[i]!)}（${humanWait.count[i]}件）` : FAILED,
    ),
    metricRow('develop の必須 CI が赤の時間', ci?.redMs ?? null, 'up', (i) =>
      ci ? hours(ci.redMs[i]!) : FAILED,
    ),
    metricRow('監督の手作業', manual?.total ?? null, 'up', (i) =>
      manual ? `${manual.total[i]}回` : FAILED,
    ),
    metricRow('差分レビューの不合格の割合', failRate, 'up', (i) => {
      if (!jury) return FAILED;
      const rate = failRate![i];
      if (rate == null) return '対象なし';
      return `${(rate * 100).toFixed(1)}%（${jury.fail[i]}/${jury.judged[i]}件）`;
    }),
    metricRow('develop の必須の検査が赤くなった回数', ci?.redCount ?? null, 'up', (i) =>
      ci ? `${ci.redCount[i]}回` : FAILED,
    ),
  ];
}

function breakdown(title: string, unit: string, rows: Array<[string, Series | undefined]>) {
  const cell = (series: Series | undefined, i: number) => (series ? `${series[i]}${unit}` : FAILED);
  return [
    `### ${title}`,
    '',
    '| 区分 | 直近24時間 | 前の24時間 |',
    '| --- | --- | --- |',
    ...rows.map(([label, series]) => `| ${label} | ${cell(series, 0)} | ${cell(series, 1)} |`),
    '',
  ];
}

/**
 * Render the section.
 *
 * @param m - Metrics / 集計
 * @returns Markdown section / Markdown の節
 */
export function formatWatchMetricsSection(m: WatchMetrics): string {
  const unclosed = m.humanWait?.unclosed ?? 0;
  return [
    '## 見張る数字',
    '',
    '| 数字 | 直近24時間 | 前の24時間 | 印 |',
    '| --- | --- | --- | --- |',
    ...mainRows(m),
    '',
    ...breakdown(
      '差し戻しの種類別',
      '件',
      BOUNCE_CAUSES.map((c) => [c, m.bounces?.byCause[c]]),
    ),
    ...breakdown(
      '監督の手作業の内訳',
      '回',
      (Object.keys(MANUAL_LABELS) as ManualGroup[]).map((g) => [
        MANUAL_LABELS[g],
        m.manual?.byGroup[g],
      ]),
    ),
    ...breakdown(
      'develop が赤くなった原因',
      '回',
      CI_CAUSES.map((c) => [CAUSE_LABELS[c], m.ci?.causes[c]]),
    ),
    '- CI の再実行、デプロイ、ブランチのまとめ直しなど、タスクの外の操作は記録がないため数えていません。',
    '- 原因はブランチ名と PR の有無からの推定です。次のコミットで直った揺らぎは環境に分けられず、監督が引き継いだエージェントのブランチはエージェントの PR に数えます。',
    ...(unclosed > 0
      ? [`- 終了の記録がない待ち ${unclosed}件は、時間と件数に入れていません。`]
      : []),
  ].join('\n');
}

/**
 * Append the section to a (possibly AI-polished) report body.
 *
 * @param body - Report Markdown / レポート本文
 * @param m - Metrics / 集計
 * @returns Body plus the section / 節を足した本文
 */
export function appendWatchMetricsSection(body: string, m: WatchMetrics): string {
  return `${body.trimEnd()}\n\n${formatWatchMetricsSection(m)}`;
}
