/**
 * code-change-record/bounce-code-change-section
 *
 * The daily report's section splitting the bounces of the window (the same five
 * causes as the bounce rate) by what the previous implementer run did to the
 * code. Reads only; not responsible for the existing verify-bounce row.
 */
import { prisma } from '../../../config/database';
import { createLogger } from '../../../config/logger';
import { BOUNCE_NUMERATOR_CAUSES } from '../../assistant/status/bounce-rate';
import {
  CODE_CHANGE_LABELS,
  loadImplementerRuns,
  summarizeCodeChange,
  type BounceByCodeChange,
  type CodeChangeBreakdown,
} from './bounce-attribution';

const log = createLogger('reporting:bounce-code-change');

const HEAD = '## 差し戻しの変更有無の内訳';

/** What the section shows; `breakdown` is null when the runs were unreadable. */
export interface BounceCodeChangeSummary {
  total: number;
  breakdown: CodeChangeBreakdown | null;
}

/**
 * Read and summarize the window. Never throws, so the daily report still ships.
 *
 * @param since - Window start / 窓の開始
 * @param until - Window end / 窓の終了
 * @returns Summary, or null when the bounces could not be read / 集計
 */
export async function loadBounceCodeChangeSummary(
  since: Date,
  until: Date,
): Promise<BounceCodeChangeSummary | null> {
  let bounces: Array<{ taskId: number | null; createdAt: Date }>;
  try {
    bounces = await prisma.workflowTransition.findMany({
      where: {
        cause: { in: [...BOUNCE_NUMERATOR_CAUSES] },
        createdAt: { gte: since, lte: until },
      },
      select: { taskId: true, createdAt: true },
    });
  } catch (err) {
    log.warn({ err }, '[daily-report] Bounce lookup failed');
    return null;
  }
  try {
    const taskIds = bounces.flatMap((b) => (b.taskId === null ? [] : [b.taskId]));
    const runs = await loadImplementerRuns(prisma, { taskIds, since });
    const inWindow = (at: Date) => at >= since && at <= until;
    return { total: bounces.length, breakdown: summarizeCodeChange(bounces, runs, inWindow) };
  } catch (err) {
    log.warn({ err }, '[daily-report] Implementer run lookup failed');
    return { total: bounces.length, breakdown: null };
  }
}

function formatSection(summary: BounceCodeChangeSummary | null): string {
  if (!summary) return `${HEAD}\n\n差し戻しの記録を取得できませんでした。`;
  const { total, breakdown } = summary;
  const lines = [
    HEAD,
    '',
    '| 項目 | 件数 |',
    '| --- | --- |',
    `| 差し戻しの合計（${BOUNCE_NUMERATOR_CAUSES.join('、')}） | ${total}件 |`,
  ];
  if (!breakdown) return [...lines, '', '内訳: 取得できませんでした'].join('\n');
  for (const key of Object.keys(breakdown.bounces) as Array<keyof BounceByCodeChange>) {
    lines.push(`| ${CODE_CHANGE_LABELS[key]} | ${breakdown.bounces[key]}件 |`);
  }
  lines.push('', `${CODE_CHANGE_LABELS.unchangedRuns}: ${breakdown.unchangedRuns}件`);
  return lines.join('\n');
}

/**
 * Append the section to a (possibly AI-polished) report body.
 *
 * @param body - Report Markdown / レポート本文
 * @param summary - Summary or null / 集計
 * @returns Body plus the section / 節を足した本文
 */
export function appendBounceCodeChangeSection(
  body: string,
  summary: BounceCodeChangeSummary | null,
): string {
  return `${body.trimEnd()}\n\n${formatSection(summary)}`;
}
