/**
 * answer-delegation-section
 *
 * The daily report's shadow-answer section (task 1745): the match rate per
 * question kind with whether it could be delegated, and the rate with and
 * without past knowledge. Appended AFTER the AI polish so its numbers are never
 * rewritten. Not responsible for drafting, judging or switching delegation on.
 */
import { createLogger } from '../../config/logger';
import type { AnswerOutcome } from '../supervision/answer-records/answer-record-types';
import type { DelegationBlocker, Rate, ShadowSummary } from '../supervision/shadow/shadow-compare';
import type { ShadowDb } from '../supervision/shadow/shadow-types';

const log = createLogger('reporting:answer-delegation');

const HEAD = '## 影の回答と委任の判定';
const KIND_LABEL: Record<string, string> = {
  criteria_adoption: '完了条件の採否',
  design_choice: '設計の選択',
  purpose_free_text: '目的の自由記述',
  other: 'その他',
  unknown: '種類不明',
  mixed: '混在',
};
const BLOCKER_LABEL: Record<DelegationBlocker, string> = {
  excluded_kind: '対象外',
  unreadable_rows: '不可（読めない記録がある）',
  too_few: '不可（20件未満）',
  low_rate: '不可（一致率90%未満）',
  bad_outcome: '不可（外れに再質問・差し戻し・結果不明がある）',
};

/** `90.0%（18/20）`, or `—（0件）` when nothing was judged. */
const rateText = ({ matches, total }: Rate) =>
  total === 0 ? '—（0件）' : `${((matches / total) * 100).toFixed(1)}%（${matches}/${total}）`;

const row = (cells: string[]) => `| ${cells.join(' | ')} |`;

/**
 * Render the section.
 *
 * @param s - Summary, or null when the rows could not be read. / 集計
 * @returns Markdown section. / Markdown の節
 */
export function formatAnswerDelegationSection(s: ShadowSummary | null): string {
  if (!s) return `${HEAD}\n\n影の回答の記録を集計できませんでした。`;
  const c = s.counts;
  const escalations = Object.entries(s.escalations)
    .map(([reason, n]) => `${reason} ${n}件`)
    .join('、');
  return [
    HEAD,
    '',
    '判定は参考値です。委任の切り替えは監督とユーザーが決めます。' +
      '保護パス・スキーマ・レビューの上書き・取り消せない操作は委任しません。',
    '',
    row(['種類', '直近20件の一致率（知識あり）', '委任の判定']),
    row(['---', '---', '---']),
    ...s.categories.map((k) =>
      row([
        KIND_LABEL[k.category] ?? k.category,
        rateText(k),
        k.blocker ? BLOCKER_LABEL[k.blocker] : '委任可',
      ]),
    ),
    '',
    row(['知識', '一致率（全期間）']),
    row(['---', '---']),
    row(['あり', rateText(s.knowledge.withKnowledge)]),
    row(['なし', rateText(s.knowledge.withoutKnowledge)]),
    '',
    `判定済み ${c.judged}件、回答待ち ${c.pending}件、未生成 ${c.missed}件、打ち切り ${c.closed}件、` +
      `人が要る質問 ${c.needsHuman}件、判定不能 ${c.indeterminate}件、読めない記録 ${c.unreadable}件。`,
    `回付の理由: ${escalations || 'なし'}`,
  ].join('\n');
}

/**
 * Append the section to a (possibly AI-polished) report body.
 *
 * @param body - Report Markdown. / レポート本文
 * @param s - Summary or null. / 集計
 * @returns Body plus the section. / 節を足した本文
 */
export function appendAnswerDelegationSection(body: string, s: ShadowSummary | null): string {
  return `${body.trimEnd()}\n\n${formatAnswerDelegationSection(s)}`;
}

/**
 * Read the stored verdicts and, for the misses, what happened after the
 * operator's answer as it stands now. Never throws, so the report still ships.
 *
 * @param now - Time the outcomes are read at. / 結果を読む時刻
 * @returns Summary, or null when it cannot be read. / 集計
 */
export async function loadAnswerDelegationSummary(now = new Date()): Promise<ShadowSummary | null> {
  try {
    const [{ prisma }, { readShadowRows, readTaskRecords }, { summarizeShadow }] =
      await Promise.all([
        import('../../config/database'),
        import('../supervision/shadow/shadow-records'),
        import('../supervision/shadow/shadow-compare'),
      ]);
    const db = prisma as unknown as ShadowDb;
    const { stored, unreadable } = await readShadowRows(db);
    const rows = stored.map((s) => s.row);
    // Only misses need an outcome; matches never block a delegation.
    const missed = rows.filter((r) => r.verdicts?.withKnowledge.verdict === 'mismatch');
    const outcomes = new Map<string, AnswerOutcome>();
    for (const taskId of new Set(missed.map((r) => r.taskId))) {
      const { records } = await readTaskRecords(db, taskId, now);
      for (const record of records) outcomes.set(record.key, record.outcome);
    }
    return summarizeShadow(rows, outcomes, unreadable);
  } catch (err) {
    log.warn({ err }, '[daily-report] Shadow answer summary unavailable');
    return null;
  }
}
