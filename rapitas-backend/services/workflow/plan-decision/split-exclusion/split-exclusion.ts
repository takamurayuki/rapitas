/**
 * split-exclusion
 *
 * Keeps the investigation decisions a split did not carry into a task out of
 * what the plan/decision check reads (#1661). The task's description records
 * them in a section of its own; their lines and the answers about them are
 * dropped on read. Database-free; deciding which decisions are excluded lives
 * in task-fit/auto-split/inherit.
 */
import { ANSWER_CAUSE, REVISION_CAUSE, type TimelineRow } from '../decision-timeline';

/** Heading of the section the investigation's decisions are written under. */
export const INVESTIGATION_DECISION_HEADING = '## 決定事項（調査の判定）';

// NOTE: Starts with 参考 so description-sections closes an intake answer here
// instead of reading the record as part of it.
/** Heading of the record of decisions a split did not carry into the task. */
export const EXCLUDED_DECISION_HEADING = '## 参考（点検対象外）: 分割で引き継がなかった調査の判断';

// NOTE: The literal of RESEARCH_CRITERIA_CAUSES.question, not imported: that
// module loads the whole research review.
/** Cause of the question whose metadata maps a design id to its summary. */
export const DESIGN_QUESTION_CAUSE = 'criteria_review_question';

const ANY_HEADING = /^#{1,6}\s/;
const LINE_START = String.raw`^\s*(?:#{1,6}\s+|[-*]\s+)?`;
const DESIGN_START = new RegExp(`${LINE_START}design[:：]([^\\s:：]+)\\s*[:：]`);
const NEXT_ANSWER = new RegExp(`${LINE_START}(?:design|criteria|split)[:：]`);

const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();

/** 要約内の区切りを全角にし、判断行の最初の「: 」を一意な境界にする。 */
export const decisionSummary = (summary: string): string => oneLine(summary).replace(/: /g, '：');

/** 新旧どちらの判断行も最初の区切りで読む。旧形式の曖昧さは推測しない。 */
export function readDecisionSummary(line: string): string | null {
  const separator = line.indexOf(': ', 2);
  return line.startsWith('- ') && separator >= 2 ? line.slice(2, separator) : null;
}

/** 分割・書き戻し時に、既知の要約と一意に対応する旧行を新しい書式へ揃える。 */
export function rewriteLegacyDecisions(
  description: string,
  decisions: { summary: string }[],
): string {
  const summaries = [...new Set(decisions.map((d) => oneLine(d.summary)))];
  if (summaries.length === 0) return description;
  const canonical = new Set(summaries.map(decisionSummary));
  let inSection = false;
  return description
    .split(/\r?\n/)
    .map((line) => {
      if (/^#{1,6}\s/.test(line)) inSection = line.trim() === INVESTIGATION_DECISION_HEADING;
      if (!inSection || canonical.has(readDecisionSummary(line) ?? '')) return line;
      // 部ごとの部分集合では照合しない。複数候補の旧行は推測せず従来の読み方を保つ。
      const matches = summaries.filter((summary) => line.startsWith(`- ${summary}: `));
      if (matches.length !== 1) return line;
      const summary = matches[0];
      return `- ${decisionSummary(summary)}: ${line.slice(summary.length + 4)}`;
    })
    .join('\n');
}

/**
 * Drop the `- <summary>: …` lines from the investigation decision section; a
 * section left without a line goes with them.
 *
 * @param description - Task description / タスクの説明
 * @param summaries - Summaries to drop / 除く判断の要約
 * @returns The description, unchanged when nothing matched / 除いた後の説明
 */
export function stripInvestigationLines(description: string, summaries: string[]): string {
  if (summaries.length === 0) return description;
  const excluded = new Set(summaries.map(decisionSummary));
  const lines = description.split('\n');
  const out: string[] = [];
  let changed = false;
  for (let i = 0; i < lines.length; ) {
    if (lines[i].trim() !== INVESTIGATION_DECISION_HEADING) {
      out.push(lines[i++]);
      continue;
    }
    let end = i + 1;
    while (end < lines.length && !ANY_HEADING.test(lines[end])) end++;
    const body = lines.slice(i + 1, end);
    const kept = body.filter((l) => !excluded.has(readDecisionSummary(l) ?? ''));
    if (kept.length === body.length) out.push(lines[i], ...body);
    else {
      changed = true;
      if (kept.some((l) => l.trim())) out.push(lines[i], ...kept);
    }
    i = end;
  }
  return changed ? out.join('\n').trimEnd() : description;
}

/**
 * Summaries recorded as not carried into the task.
 *
 * @param description - Task description / タスクの説明
 * @returns Recorded summaries; empty without the record / 記録された要約
 */
export function readExcludedSummaries(description: string): string[] {
  const summaries: string[] = [];
  let inRecord = false;
  for (const line of description.split(/\r?\n/)) {
    if (ANY_HEADING.test(line)) inRecord = line.trim() === EXCLUDED_DECISION_HEADING;
    else if (inRecord && line.startsWith('- ')) summaries.push(line.slice(2).trim());
  }
  return summaries;
}

/**
 * The description without the lines of the decisions its own record excludes.
 *
 * @param description - Task description / タスクの説明
 * @returns The filtered description / 除外を適用した説明
 */
export function dropExcludedDecisionLines(description: string): string {
  return stripInvestigationLines(description, readExcludedSummaries(description));
}

function parseMetadata(raw: string | null): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw ?? '{}');
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** Design id → summary, as the question asked it. */
function askedSummaries(metadata: Record<string, unknown>): Map<string, string> {
  const open = (metadata.taskFit as { openDecisions?: unknown } | undefined)?.openDecisions;
  const asked = new Map<string, string>();
  for (const d of Array.isArray(open) ? (open as { id?: unknown; summary?: unknown }[]) : []) {
    if (typeof d?.id === 'string' && typeof d.summary === 'string') {
      asked.set(d.id, oneLine(d.summary));
    }
  }
  return asked;
}

/**
 * Cut the `design:<id>:` blocks whose id asks about an excluded summary. A
 * heading block runs to the next heading or answer line; a plain one also ends
 * at a blank line, so unmarked text a person wrote stays.
 */
function cutAnswers(text: string, asked: Map<string, string>, excluded: Set<string>): string {
  let skipping: 'heading' | 'plain' | null = null;
  const out: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (skipping) {
      const ended =
        ANY_HEADING.test(line) || NEXT_ANSWER.test(line) || (skipping === 'plain' && !line.trim());
      if (!ended) continue;
      skipping = null;
    }
    const id = DESIGN_START.exec(line)?.[1];
    const summary = id === undefined ? undefined : asked.get(id);
    if (summary !== undefined && excluded.has(summary)) {
      skipping = ANY_HEADING.test(line.trimStart()) ? 'heading' : 'plain';
    } else {
      out.push(line);
    }
  }
  return out.join('\n').trim();
}

/**
 * Cut the answers about excluded decisions from answer and revision rows. Ids
 * are mapped by the latest design question before each row, because a repeated
 * research can reuse an id for another decision. Stored rows are not changed.
 *
 * @param rows - Transition rows, question rows included / 質問の行を含む遷移
 * @param excluded - Excluded summaries / 除外した要約
 * @returns Rows with filtered metadata / 絞り込んだ行
 */
export function filterExcludedAnswers(rows: TimelineRow[], excluded: string[]): TimelineRow[] {
  if (excluded.length === 0) return rows;
  const dropped = new Set(excluded.map(oneLine));
  let asked = new Map<string, string>();
  const ordered = [...rows].sort(
    (a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id - b.id,
  );
  return ordered.map((row) => {
    const meta = parseMetadata(row.metadata);
    if (row.cause === DESIGN_QUESTION_CAUSE) asked = askedSummaries(meta);
    else if (row.cause === REVISION_CAUSE && typeof meta.instruction === 'string') {
      const instruction = cutAnswers(meta.instruction, asked, dropped);
      return { ...row, metadata: JSON.stringify({ ...meta, instruction }) };
    } else if (row.cause === ANSWER_CAUSE && meta.operatorAnswer) {
      const given = meta.operatorAnswer as { answer?: unknown; questionExcerpt?: unknown };
      if (typeof given.answer !== 'string') return row;
      const excerpt =
        typeof given.questionExcerpt === 'string'
          ? given.questionExcerpt
              .split('\n')
              .filter((l) => ![...dropped].some((s) => l.includes(s)))
              .join('\n')
          : undefined;
      const operatorAnswer = {
        answer: cutAnswers(given.answer, asked, dropped),
        ...(excerpt === undefined ? {} : { questionExcerpt: excerpt }),
      };
      return { ...row, metadata: JSON.stringify({ ...meta, operatorAnswer }) };
    }
    return row;
  });
}
