/**
 * learning-effect render
 *
 * Turns the computed results into Markdown tables and lists for
 * learning-effect-report.ts. Does no reading or counting of its own.
 */
import type {
  Comparison,
  Verdict,
} from '../../../services/self-improvement/learning-effect/before-after';
import {
  REJECTION_KINDS,
  type RejectionKind,
} from '../../../services/self-improvement/learning-effect/rejection-kind';
import type { buildWeekly } from '../../../services/self-improvement/learning-effect/rejection-weekly';

/** One learning compared before and after it arrived. */
export interface LearningRow {
  name: string;
  date: Date | null;
  kind: RejectionKind | null;
  comparison: Comparison;
}

export interface ReportModel {
  asOf: Date;
  firstRecordAt: Date | null;
  weekly: ReturnType<typeof buildWeekly>;
  lessons: LearningRow[];
  excluded: Array<{ file: string; title: string; reason: string }>;
  knowledge: Array<LearningRow & { archived: boolean }>;
  missingSupervisorSlugs: string[];
  supervisorCount: number;
  playbookCount: number;
  otherKnowledgeCount: number;
}

const VERDICTS: Record<Verdict, string> = {
  decreased: '減った',
  not_decreased: '減っていない',
  too_recent: '期間不足',
  before_records: '期間不足(記録開始前)',
  unmapped: '対応不明',
  undated: '対応不明(日付不明)',
};

const day = (d: Date | null) => (d ? d.toISOString().slice(0, 10) : '不明');
// NOTE: Backslashes must be escaped together with pipes, or an input `\|` would
// become an escaped backslash followed by a live column separator.
const cell = (s: string) => s.replace(/[\\|]/g, '\\$&');
const num = (n: number | null) => (n === null ? '-' : String(n));

function verdictText(c: Comparison): string {
  const both = c.verdict === 'not_decreased' && c.before === 0 && c.after === 0;
  return `${VERDICTS[c.verdict]}${both ? '(前後とも0件)' : ''}`;
}

function learningTable(head: string, rows: readonly LearningRow[]): string[] {
  return [
    `| ${head} | 入った日 | 対応 | 差し戻し 前→後 (完了タスク 前→後) | 判定 |`,
    '| --- | --- | --- | --- | --- |',
    ...rows.map(({ name, date, kind, comparison: c }) => {
      const counts = `${num(c.before)}→${num(c.after)} (${num(c.beforeDone)}→${num(c.afterDone)})`;
      return `| ${cell(name)} | ${day(date)} | ${kind ?? '対応不明'} | ${counts} | ${verdictText(c)} |`;
    }),
  ];
}

const bullets = (items: string[]) => [`${items.length}件`, '', ...items.map((i) => `- ${i}`)];

function weeklySection({ weekly, firstRecordAt }: ReportModel): string[] {
  const sum = (a: number[]) => a.reduce((x, y) => x + y, 0);
  const row = (name: string, values: number[]) =>
    `| ${name} | ${values.join(' | ')} | ${sum(values)} |`;
  const totals = weekly.weeks.map((_, i) => sum(REJECTION_KINDS.map((k) => weekly.counts[k][i]!)));
  return [
    '## 差し戻しの週次の件数',
    '',
    `最古の対象行: ${firstRecordAt?.toISOString() ?? 'なし'}。列は週の開始日(UTC)。`,
    '',
    `| 種類 | ${weekly.weeks.map((w) => day(w.from).slice(5)).join(' | ')} | 計 |`,
    `| --- |${' --- |'.repeat(weekly.weeks.length + 1)}`,
    ...REJECTION_KINDS.map((k) => row(k, weekly.counts[k])),
    row('合計', totals),
    '',
    `- 対象行の数: ${weekly.targetCount}`,
    `- 同じ差し戻しの重複として除いた件数: ${weekly.excludedCount}`,
    `- 表の合計: ${weekly.total}`,
    `- 照合: ${weekly.targetCount} - ${weekly.excludedCount} = ${weekly.total}`,
    '',
    '### その他の内訳',
    '',
    ...bullets(
      weekly.otherByCause.map(
        (o) => `\`${o.cause}\`: ${o.count}件 ${o.samples.map((s) => `「${s}」`).join(' ')}`,
      ),
    ),
  ];
}

/**
 * Render the whole report.
 *
 * @param model - Computed results / 計算結果
 * @returns Markdown / Markdown 文字列
 */
export function renderReport(model: ReportModel): string {
  const { lessons, knowledge } = model;
  const unmapped = (rows: readonly LearningRow[]) => rows.filter((r) => r.kind === null).length;
  const notDecreased = [...lessons, ...knowledge]
    .filter((r) => r.comparison.verdict === 'not_decreased')
    .map((r) => `${r.name}: ${r.kind} ${r.comparison.before}→${r.comparison.after}`);
  const notInPrompts = [
    'LearningPattern(担当の指示に読み込まれない)',
    'WorkflowLearningRecord(担当の指示に読み込まれない)',
    ...lessons.map((l) => `docs/lessons: ${l.name}`),
    // NOTE: Only the playbook injection skips archived entries; ordinary recall
    // still lists them as candidates (services/memory/recall/recall-config.ts),
    // so the line must not claim they never reach a prompt.
    ...knowledge
      .filter((k) => k.archived)
      .map((k) => `archived の知識(手順書の専用経路は除外。通常の想起の候補には残る): ${k.name}`),
  ];

  return [
    `# 学びの効果の測定 (基準時刻 ${model.asOf.toISOString()})`,
    '',
    '前後の件数は事実の比較で、因果は示さない。削除されたタスクの遷移は含まれない。',
    '',
    ...weeklySection(model),
    '',
    '## docs/lessons の教訓の前後4週間',
    '',
    ...learningTable('教訓', lessons),
    '',
    `教訓 ${lessons.length}件(対応不明 ${unmapped(lessons)}件)。教訓でない見出しとして除外 ${model.excluded.length}件:`,
    '',
    ...model.excluded.map((e) => `- ${e.title} (${e.file}): ${e.reason}`),
    '',
    '## 監督の教訓と手順書の前後4週間',
    '',
    ...learningTable('知識', knowledge),
    '',
    `- 監督の教訓: ${model.supervisorCount}件`,
    `- 手順書: ${model.playbookCount}件`,
    `- 個別に比べた知識のうち対応不明: ${unmapped(knowledge)}件`,
    `- 上記以外の KnowledgeEntry (対応不明): ${model.otherKnowledgeCount}件`,
    `- 対応表にあるが未登録の監督の教訓: ${model.missingSupervisorSlugs.join(', ') || '0件'}`,
    '',
    '## 前後で減っていない学び',
    '',
    ...bullets(notDecreased),
    '',
    '## 指示に入っていない学び',
    '',
    ...bullets(notInPrompts),
    '',
  ].join('\n');
}
