/**
 * usage-aggregate-section
 *
 * Daily-report section "使用量" built from the weekly usage report. A failed
 * load drops only this section (a one-line note remains); never throws.
 */
import { createLogger } from '../../../config/logger';
import { collectUsageReport } from './usage-aggregate-collect';
import type { UsageReport } from './usage-aggregate-types';

const log = createLogger('reporting:usage-section');
const MAX_ROWS = 20;

/**
 * Load the usage report for the daily report; null on any failure.
 *
 * @param now - Report end / 集計終端
 * @returns Report or null / レポート、失敗時 null
 */
export async function loadUsageSummary(now: Date): Promise<UsageReport | null> {
  try {
    return await collectUsageReport(now);
  } catch (err) {
    log.warn({ err }, '[usage-section] Failed to load usage — section omitted');
    return null;
  }
}

const fmt = (n: number) => n.toLocaleString('en-US');
/** Keep a stray pipe in a model name from splitting a table cell. */
const cell = (v: string) => v.replace(/\|/g, '\\|');
const minutes = (ms: number) => (ms / 60_000).toFixed(1);

/**
 * Render the section markdown.
 *
 * @param report - Usage report, or null when loading failed / レポートまたは null
 * @returns Markdown / 節の Markdown
 */
export function formatUsageSection(report: UsageReport | null): string {
  if (!report) return '## 使用量（直近7日）\n\n使用量を取得できませんでした。';
  const lines = ['## 使用量（直近7日）', ''];
  if (report.rows.length === 0) {
    lines.push('対象期間の実行はありません。');
    return lines.join('\n');
  }
  lines.push(
    '| 役割 | モデル | プロバイダー | 回数 | 時間(分) | 入力 | 出力 | キャッシュ | 未記録/0 |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
  );
  for (const r of report.rows.slice(0, MAX_ROWS)) {
    lines.push(
      `| ${cell(r.role)} | ${cell(r.model)} | ${cell(r.provider)} | ${fmt(r.executionCount)} | ${minutes(r.totalDurationMs)} | ${fmt(r.inputTokens)} | ${fmt(r.outputTokens)} | ${fmt(r.cacheCreationTokens + r.cacheReadTokens)} | ${r.unrecordedExecutionCount}/${r.zeroTokenCount} |`,
    );
  }
  if (report.rows.length > MAX_ROWS)
    lines.push('', `他 ${report.rows.length - MAX_ROWS} 行は省略。`);
  const t = report.totals;
  lines.push(
    '',
    `- 1時間窓の最大: ${t.hourlyMax1h.executionCount} 回 / ${minutes(t.hourlyMax1h.durationMs)} 分 / ${fmt(t.hourlyMax1h.tokens)} トークン`,
    `- 5時間窓の最大: ${t.maxWindow5h.executionCount} 回 / ${minutes(t.maxWindow5h.durationMs)} 分 / ${fmt(t.maxWindow5h.tokens)} トークン`,
    `- 1日の最大: ${t.dailyMax.executionCount} 回 / ${minutes(t.dailyMax.durationMs)} 分 / ${fmt(t.dailyMax.tokens)} トークン`,
    `- 役割が不明: ${report.unknown.roleCount} 件、プロバイダーが不明: ${report.unknown.providerCount} 件`,
  );
  return lines.join('\n');
}

/**
 * Append the usage section to a report body.
 *
 * @param body - Report markdown / 本文
 * @param report - Usage report or null / レポートまたは null
 * @returns Body with the section / 節を足した本文
 */
export function appendUsageSection(body: string, report: UsageReport | null): string {
  return `${body}\n\n${formatUsageSection(report)}`;
}
