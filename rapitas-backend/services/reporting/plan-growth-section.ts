/**
 * plan-growth-section
 *
 * The daily report's "plan growth" section (task 1623): carved-out follow-up
 * tasks, plan revisions and declared-file growth over the baseline. Appended
 * AFTER the AI polish so the numbers are never rewritten. Reading and
 * aggregating the records is daily-report-collect.
 */

/** Plan growth of the tasks active in the window, cumulative since each baseline. */
export interface PlanGrowthSummary {
  /** Unique follow-up tasks carved out, cumulative since each baseline. */
  carvedTaskCount: number;
  followUpTaskIds: number[];
  revisionCount: number;
  addedFileCount: number;
  /** Tasks with a growth record inside the window. */
  activeTaskCount: number;
  /** Active tasks without a baseline; excluded from revisions and growth. */
  noBaselineTaskCount: number;
}

const HEAD = '## 計画の広がり';

/**
 * Render the section.
 *
 * @param s - Summary, or null when the records could not be read / 集計（取得失敗は null）
 * @returns Markdown section / 節の Markdown
 */
export function formatPlanGrowthSection(s: PlanGrowthSummary | null): string {
  if (!s) return `${HEAD}\n\n計画の広がりの記録を取得できませんでした。`;
  const lines = [
    HEAD,
    '',
    '直近24時間に計画の版・基準・切り出しの記録があったタスクの、基準以降の累積です。同じ値が活動のある日に繰り返し載ります。',
    '',
    '| 項目 | 値 |',
    '| --- | --- |',
    `| 切り出し件数 | ${s.carvedTaskCount}件 |`,
    `| 作り直し回数 | ${s.revisionCount}回 |`,
    `| 基準からの増加 | ${s.addedFileCount}件 |`,
    '',
    '基準からの増加は宣言ファイル数です（基準より後の版の最大と基準の差、下限0、タスクごとの合計）。',
  ];
  if (s.noBaselineTaskCount > 0) {
    lines.push(
      `基準（最初に承認した版）の記録がないタスク ${s.noBaselineTaskCount}件は、作り直し回数と基準からの増加に含みません。`,
    );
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
export function appendPlanGrowthSection(body: string, s: PlanGrowthSummary | null): string {
  return `${body.trimEnd()}\n\n${formatPlanGrowthSection(s)}`;
}
