/**
 * split-inheritance
 *
 * What each part of a split inherits (#1661): which of the investigation's
 * design decisions concern it, and the descriptions of the follow-ups and of
 * the task that stays. Filing lives in task-fit-split.ts; leaving the excluded
 * decisions out of the check lives in plan-decision/split-exclusion.
 */
import { prisma } from '../../../../../config';
import {
  EXCLUDED_DECISION_HEADING,
  INVESTIGATION_DECISION_HEADING,
  decisionSummary,
  readDecisionSummary,
  rewriteLegacyDecisions,
  stripInvestigationLines,
} from '../../../plan-decision/split-exclusion';
import { extractTaskFit, type FitDecision } from '../../task-fit';
import { SPLIT_MARKER_PREFIX } from '../task-fit-split-judge';
import type { SplitPart } from '../task-fit-split-parts';
import { inheritBoundaryTable, type BoundarySpec } from './boundary-table';

const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();
const fileList = (files: string[]) => (files.length > 0 ? files.join('、') : 'なし');
const unique = <T>(xs: T[]) => [...new Set(xs)];

/**
 * The design decisions the researcher left open, from research.md.
 *
 * @param taskId - Task being split / 分割するタスク
 * @param db - A transaction client when the split runs inside one / 読み取り先
 * @returns The decisions; empty without a report / 判断の一覧
 * @throws Whatever the read throws: a split must not silently carry every
 *   decision into every part. / 読み取り失敗
 */
export async function readFitDecisions(
  taskId: number,
  db: Pick<typeof prisma, 'workflowFile'> = prisma,
): Promise<FitDecision[]> {
  const row = await db.workflowFile.findFirst({
    where: { taskId, fileType: 'research' },
    orderBy: { updatedAt: 'desc' },
    select: { content: true },
  });
  return extractTaskFit(row?.content ?? '')?.openDecisions ?? [];
}

const concerns = (decision: FitDecision, part: SplitPart) =>
  (decision.purposeIds ?? []).some((id) => part.purposeIds.includes(id));

// NOTE: By summary, and one concerning decision is enough: dropping too much
// would let the check pass without looking.
function summariesFor(decisions: FitDecision[], part: SplitPart): string[] {
  return unique(decisions.filter((d) => concerns(d, part)).map((d) => oneLine(d.summary)));
}

/** The written decision lines of the given summaries, in document order. */
function decisionLines(description: string, summaries: string[]): string[] {
  const lines: string[] = [];
  const selected = new Set(summaries.map(decisionSummary));
  let inSection = false;
  for (const line of description.split(/\r?\n/)) {
    if (/^#{1,6}\s/.test(line)) inSection = line.trim() === INVESTIGATION_DECISION_HEADING;
    else if (inSection && selected.has(readDecisionSummary(line) ?? '')) lines.push(line);
  }
  return lines;
}

/**
 * The description of a follow-up: its scope, the decisions that concern it and
 * the task's description without any investigation decision line.
 *
 * @param taskId - Task being split / 分割元
 * @param index - Index of the part / 部の番号（0始まり）
 * @param part - The part / 部
 * @param original - The task's description / 元の説明
 * @param decisions - Open decisions of the report / 調査の判断
 * @param boundaryRows - Parent boundary-table rows the part inherits; omitted copies all / 引き継ぐ境界の表の行
 * @returns The description / 後続の説明
 */
export function childDescription(
  taskId: number,
  index: number,
  part: SplitPart,
  original: string,
  decisions: FitDecision[],
  boundaryRows?: BoundarySpec,
): string {
  original = rewriteLegacyDecisions(original, decisions);
  const boundary = inheritBoundaryTable(taskId, original, boundaryRows);
  const inherited = decisionLines(original, summariesFor(decisions, part));
  return [
    `${SPLIT_MARKER_PREFIX}${taskId} / ${index + 1}`,
    '',
    '## このタスクの範囲',
    `- 目的: ${part.title}`,
    `- 範囲: ${part.scope}`,
    `- 対象ファイル: ${fileList(part.files)}`,
    '',
    ...(inherited.length > 0 ? [INVESTIGATION_DECISION_HEADING, ...inherited, ''] : []),
    // Before the reference section so the two copies of the table read as different things.
    ...(boundary ? [boundary.section, ''] : []),
    `## 元のタスク #${taskId} の説明（参考）`,
    stripInvestigationLines(
      original,
      decisions.map((d) => d.summary),
    ),
  ].join('\n');
}

/**
 * The decision line a split writes into the task that stays.
 *
 * @param parts - Parts in filing order / 起票順の部
 * @param ids - Follow-up ids / 後続のID
 * @returns The text / 本文
 */
export function decisionText(parts: SplitPart[], ids: number[]): string {
  const [first] = parts;
  if (parts.every((p) => p.files.length === 0)) {
    const rest = ids.map((id) => `#${id}`).join('、');
    return `このタスクは1部目「${first.title}」（${first.scope}）に絞る。残りは ${rest}`;
  }
  const rest = parts
    .slice(1)
    .map((p, i) => `#${ids[i]}「${p.title}」（対象: ${fileList(p.files)}）`)
    .join('、');
  return `このタスクは1部目「${first.title}」（${first.scope}。対象: ${fileList(first.files)}）に絞る。残りは ${rest}`;
}

/** What the task that stays does not keep. */
export interface ParentExclusion {
  /** The description with the excluded lines moved to the record / 新しい説明 */
  description: (current: string, write: (stripped: string) => string) => string;
  /** For the split's activity record / 分割の記録用 */
  excluded: { id: string; summary: string }[];
}

/**
 * Which decisions part 1 does not keep, and how its description records them.
 *
 * @param parts - Parts in filing order / 起票順の部
 * @param ids - Follow-up ids / 後続のID
 * @param decisions - Open decisions of the report / 調査の判断
 * @returns The rewrite and the excluded decisions / 書き換えと除外一覧
 */
export function parentExclusion(
  parts: SplitPart[],
  ids: number[],
  decisions: FitDecision[],
): ParentExclusion {
  const kept = new Set(summariesFor(decisions, parts[0]));
  const out = decisions.filter((d) => !kept.has(oneLine(d.summary)));
  const summaries = unique(out.map((d) => oneLine(d.summary)));
  const relatedParts = (summary: string) => {
    const related = parts
      .slice(1)
      .flatMap((p, i) => (summariesFor(out, p).includes(summary) ? [`#${ids[i]}`] : []));
    return related.join('、') || '申告なし';
  };
  return {
    excluded: out.map((d) => ({ id: d.id, summary: oneLine(d.summary) })),
    description: (current, write) => {
      current = rewriteLegacyDecisions(current, decisions);
      if (summaries.length === 0) return write(current);
      const record = summaries.flatMap((summary) => {
        const matches = decisionLines(current, [summary]);
        const written = matches[matches.length - 1];
        return [
          `- ${summary}`,
          `  決定: ${written ? written.slice(written.indexOf(': ') + 2) : '分割の時点で未回答'}`,
          `  関係する部: ${relatedParts(summary)}`,
        ];
      });
      const body = write(stripInvestigationLines(current, summaries));
      return [body, '', EXCLUDED_DECISION_HEADING, ...record].join('\n');
    },
  };
}
