/**
 * recall-eval-scoring
 *
 * Pure scoring for the recall evaluation (task 1606): the gold set of a past
 * question is the knowledge it declared as used (`## 使用知識` section and
 * `使用知識 K-…` lines); the query is the question with those refs removed so
 * the lexical channel cannot read the answer. Measures whether the relevant
 * entries came to the TOP (hit@5, MRR), not how many hits came back.
 * NOT responsible for reading the DB or embedding (scripts/knowledge-recall-eval.ts).
 */
import { parseKnowledgeUsage } from '../outcome-reinforcement';
import { parseQuestionOptionsBlock } from '../../workflow/question-options-parser';

/** Printed with every report: the gold set favours the current model. */
export const EVAL_BIAS_NOTE =
  '注: 正解は現行の検索が出した知識から申告されたもので、現行モデルに有利に偏る。コーパスは正解行と決定的に選んだ別の行の近似である。';

const INLINE_USAGE_RE = /使用知識[^\n]*/g;
const REF_RE = /K[-–]?(\d+)/gi;

/**
 * Knowledge ids a past question / answer declared as used.
 *
 * @param md - question.md version (with the answer). / 質問の版
 * @returns Gold ids, sorted, without the ones flagged wrong. / 正解ID
 */
export function extractGoldIds(md: string): number[] {
  const usage = parseKnowledgeUsage(md);
  const ids = new Set<number>(usage.used);
  const wrong = new Set<number>(usage.wrong);
  for (const line of md.match(INLINE_USAGE_RE) ?? []) {
    if (/^使用知識\s*$/.test(line.trim())) continue; // a heading, handled above
    const values = /誤り|間違|矛盾|wrong|incorrect|outdated/i.test(line) ? wrong : ids;
    for (const m of line.matchAll(REF_RE)) values.add(Number(m[1]));
  }
  for (const id of wrong) ids.delete(id);
  return [...ids].filter((n) => Number.isInteger(n) && n > 0).sort((a, b) => a - b);
}

/**
 * 検索文から回答の追記、使用知識の節・行、K番号を除く。
 *
 * @param md - Question text. / 質問文
 * @returns Query text. / 問い合わせ文
 */
export function stripKnowledgeRefs(md: string): string {
  const question = md.split(/^#{1,3}[^\S\r\n]+(?:回答|Answer)[^\S\r\n]*\r?$/im, 1)[0];
  return question
    .replace(
      /^#{1,3}[^\S\r\n]+(?:使用知識|Knowledge Used)[^\S\r\n]*\r?$[\s\S]*?(?=^#{1,3}[^\S\r\n]|(?![\s\S]))/gim,
      '',
    )
    .replace(INLINE_USAGE_RE, '')
    .replace(REF_RE, '')
    .replace(/[ \t]+\n/g, '\n')
    .trim();
}

/**
 * Whether any gold id is in the top k.
 *
 * @param ranked - Returned ids, best first. / 検索結果
 * @param gold - Gold ids. / 正解
 * @param k - Cut-off. / 上位件数
 * @returns 1 or 0. / 命中
 */
export function hitAtK(ranked: number[], gold: number[], k = 5): number {
  const g = new Set(gold);
  return ranked.slice(0, k).some((id) => g.has(id)) ? 1 : 0;
}

/**
 * Reciprocal rank of the first gold id (0 when absent).
 *
 * @param ranked - Returned ids, best first. / 検索結果
 * @param gold - Gold ids. / 正解
 * @returns 1/rank or 0. / 逆順位
 */
export function reciprocalRank(ranked: number[], gold: number[]): number {
  const g = new Set(gold);
  const i = ranked.findIndex((id) => g.has(id));
  return i < 0 ? 0 : 1 / (i + 1);
}

/** Aggregate of one (model, method) run. */
export interface EvalSummary {
  cases: number;
  /** Questions without a gold set, left out of the denominator. */
  skippedNoGold: number;
  hitAt5: number;
  mrr: number;
}

/**
 * Mean hit@5 and MRR over cases; cases without gold are counted and skipped.
 *
 * @param cases - gold + ranked ids per question. / 評価の組
 * @returns Summary. / 集計
 */
export function aggregateEval(cases: Array<{ gold: number[]; ranked: number[] }>): EvalSummary {
  const scored = cases.filter((c) => c.gold.length > 0);
  const n = scored.length;
  const sum = (f: (c: { gold: number[]; ranked: number[] }) => number) =>
    scored.reduce((s, c) => s + f(c), 0);
  return {
    cases: n,
    skippedNoGold: cases.length - n,
    hitAt5: n === 0 ? 0 : sum((c) => hitAtK(c.ranked, c.gold, 5)) / n,
    mrr: n === 0 ? 0 : sum((c) => reciprocalRank(c.ranked, c.gold)) / n,
  };
}

/**
 * Deterministic corpus: every gold id plus an evenly spaced sample of others.
 *
 * @param allIds - Eligible KB ids. / 全ID
 * @param goldIds - Gold ids. / 正解ID
 * @param extra - Number of non-gold rows. / 追加件数
 * @returns Sorted corpus ids. / コーパス
 */
export function sampleCorpusIds(allIds: number[], goldIds: number[], extra = 2000): number[] {
  const gold = new Set(goldIds);
  const others = [...allIds].filter((id) => !gold.has(id)).sort((a, b) => a - b);
  const step = Math.max(1, others.length / Math.max(1, extra));
  const picked = new Set<number>();
  for (let i = 0; picked.size < Math.min(extra, others.length); i++)
    picked.add(others[Math.floor(i * step)]);
  return [...new Set([...gold].filter((id) => allIds.includes(id))), ...picked].sort(
    (a, b) => a - b,
  );
}

/**
 * Plain-text table of results, always followed by the bias note.
 *
 * @param rows - One row per (model, method). / 結果
 * @returns Report text. / レポート
 */
export function formatEvalReport(
  rows: Array<{ model: string; method: string } & EvalSummary>,
): string {
  const lines = [
    '| モデル | 引き方 | 件数 | 正解なし | hit@5 | MRR |',
    '| --- | --- | --- | --- | --- | --- |',
  ];
  for (const r of rows) {
    lines.push(
      `| ${r.model} | ${r.method} | ${r.cases} | ${r.skippedNoGold} | ${r.hitAt5.toFixed(3)} | ${r.mrr.toFixed(3)} |`,
    );
  }
  return `${lines.join('\n')}\n\n${EVAL_BIAS_NOTE}`;
}

/** One past question usable as an evaluation case. */
export interface EvalQuestion {
  taskId: number;
  themeId: number | null;
  /** Question text with the answer refs removed. */
  query: string;
  gold: number[];
  questionKind: string | null;
}

/**
 * Turn question.md versions into evaluation cases. Versions without a gold
 * set are COUNTED (not silently dropped) so the report can say how many were
 * left out; duplicates of the same query are counted once.
 *
 * @param files - question.md versions, newest first. / 質問の版
 * @param themeOf - taskId → themeId. / テーマ
 * @param maxQ - Max cases with gold. / 上限
 * @returns Cases and the number of distinct questions without gold. / 評価の組と正解なしの件数
 */
export function collectEvalQuestions(
  files: Array<{ taskId: number; content: string }>,
  themeOf: (taskId: number) => number | null,
  maxQ: number,
): { questions: EvalQuestion[]; noGold: number; unrestored: number } {
  const questions: EvalQuestion[] = [];
  const answered = new Set<string>();
  const noGold = new Set<string>();
  const unrestored = new Set<string>();
  for (const f of files) {
    if (questions.length >= maxQ) break;
    const text = stripKnowledgeRefs(f.content);
    const prose = text
      .replace(/^```json:options[^\S\r\n]*\r?\n[\s\S]*?^```[^\S\r\n]*$/gm, '')
      .trim();
    const block = parseQuestionOptionsBlock(text);
    const summaries = [...new Set(block?.questions.map((q) => q.summary.trim()) ?? [])];
    const query = [prose, ...summaries.filter((summary) => !prose.includes(summary))]
      .filter(Boolean)
      .join('\n');
    const key = `${f.taskId}:\n${text}`;
    if (answered.has(key)) continue;
    const gold = extractGoldIds(f.content);
    if (gold.length === 0) {
      noGold.add(key);
      continue;
    }
    noGold.delete(key);
    if (!query || /^#{1,3}\s*(?:質問|Question)\s*$/i.test(query)) {
      unrestored.add(key);
      continue;
    }
    answered.add(key);
    const kind = block?.kind;
    questions.push({
      taskId: f.taskId,
      themeId: themeOf(f.taskId),
      query: query.slice(0, 3000),
      gold,
      questionKind: typeof kind === 'string' ? kind : null,
    });
  }
  return { questions, noGold: noGold.size, unrestored: unrestored.size };
}

/**
 * JSON report, always carrying the bias note and the questions left out.
 *
 * @param meta - Case, no-gold and corpus counts, plus extra fields (failures, decision). / 件数と追加の項目
 * @param rows - One row per (model, method). / 結果
 * @returns JSON text. / JSON
 */
export function formatEvalJson(
  meta: { questions: number; noGold: number; corpus: number } & Record<string, unknown>,
  rows: Array<{ model: string; method: string } & EvalSummary>,
): string {
  return JSON.stringify({ ...meta, note: EVAL_BIAS_NOTE, results: rows }, null, 2);
}

/** Minimum evaluated questions before a switch is even considered. */
export const SWITCH_MIN_QUESTIONS = 30;
/** Required hit@5 gain over the current model (5 percentage points). */
export const SWITCH_MIN_HIT_GAIN = 0.05;
/** Method the decision compares (the production retrieval path). */
export const SWITCH_METHOD = 'hybrid';

/** Outcome of {@link decideModelSwitch}. */
export interface SwitchDecision {
  switchTo: string | null;
  reason: 'improved' | 'no_improvement' | 'insufficient_questions' | 'incomplete';
}

/**
 * Decide whether a candidate model should replace the current one. Never
 * switches on an incomplete comparison (a model failed, or no baseline row).
 *
 * @param rows - Summaries per (model, method) on the SAME questions. / 評価結果
 * @param opts - Current model and whether every model completed. / 現行モデルと完了状況
 * @returns Model to switch to (or null) and why. / 切り替え先と理由
 */
export function decideModelSwitch(
  rows: Array<{ model: string; method: string } & EvalSummary>,
  opts: { baseline: string; complete: boolean },
): SwitchDecision {
  const at = rows.filter((r) => r.method === SWITCH_METHOD);
  const base = at.find((r) => r.model === opts.baseline);
  if (!opts.complete || !base) return { switchTo: null, reason: 'incomplete' };
  if (base.cases < SWITCH_MIN_QUESTIONS)
    return { switchTo: null, reason: 'insufficient_questions' };
  const eps = 1e-9;
  const better = at
    .filter((r) => r.model !== opts.baseline && r.cases === base.cases)
    .filter((r) => r.hitAt5 - base.hitAt5 + eps >= SWITCH_MIN_HIT_GAIN && r.mrr + eps >= base.mrr)
    .sort((a, b) => b.hitAt5 - a.hitAt5 || b.mrr - a.mrr || a.model.localeCompare(b.model));
  return better.length > 0
    ? { switchTo: better[0].model, reason: 'improved' }
    : { switchTo: null, reason: 'no_improvement' };
}
