/**
 * zero-diff-pr-intent
 *
 * Reads a task's title or description and decides whether it asks THIS task to
 * resolve a given PR's conflict. Not responsible for reading the PR or the diff
 * (zero-diff-pr-completion.ts).
 */

const RESOLVES = String.raw`(?!\d)\s*(?:「[^」]*」)?\s*の(?:マージ)?競合を(?:解消|解決|解く|解い)`;
const SENTENCE_END = /[。．！？!?\n]/;
/** Only a bare statement, a list marker or a goal label may precede it (「- 目的:」「1.」). */
const LEAD_IN = /^\s*(?:[-*・]|\d+[.)．])?\s*(?:(?:目的|ゴール|やること|依頼|内容)\s*[:：]\s*)?$/;
/** Present/imperative endings only: a past tense (した/た) records work already done. */
const AFFIRMATIVE_TAIL = /^(?:する|します|して|て)?(?:こと|ください|下さい)?\s*$/;
/** 「解消し、マージ可能にする」: a continuative clause must itself end affirmatively. */
const CONTINUATIVE = /^(?:し|して|て)[、,]\s*(.*)$/;
const CLAUSE_END = /(?:する|します|してください|すること)\s*$/;
const NEGATIVE = /ない|不要|対象外|範囲外|スコープ外/;
// NOTE: An exclusion only vetoes when it points back at THE work (この作業 / これ / 上記).
// A bare 「不要な変更は行わない」 constrains something else and must not veto (#1665).
const ANAPHOR =
  /この(?:作業|対応|件|競合)|(?:これ|それ)(?!まで|ぞれ|以外|以降)|上記|同作業|当該|本件/;
const EXCLUSION = /対象外|範囲外|スコープ外|[別他]の?タスク|行わない|扱わない|しない|不要|除外|例/;
const OUT_OF_SCOPE = /(?:本|この)タスクの?(?:対象外|範囲外|スコープ外)/;
const PAREN = /[（(]([^）)]*)[）)]/g;

/** Whether one sentence or parenthetical rules the work out or hands it elsewhere. */
function vetoes(clause: string, prNumber: number): boolean {
  if (OUT_OF_SCOPE.test(clause)) return true;
  if (ANAPHOR.test(clause) && EXCLUSION.test(clause)) return true;
  // 「実際の依頼対象は PR #1900」: the request is about another PR.
  for (const m of clause.matchAll(/対象は\s*PR\s*#(\d+)/g)) {
    if (Number(m[1]) !== prNumber) return true;
  }
  return false;
}

/** A bare tag 「（対象外）」 has no subject of its own, so it qualifies the request itself. */
function tagVetoes(tail: string): boolean {
  for (const m of tail.matchAll(PAREN)) {
    const inner = m[1] ?? '';
    if (!/[はをが]/.test(inner) && (EXCLUSION.test(inner) || /済/.test(inner))) return true;
  }
  return false;
}

function endsAffirmatively(tail: string): boolean {
  if (tagVetoes(tail)) return false;
  const bare = tail.replace(PAREN, '');
  if (AFFIRMATIVE_TAIL.test(bare)) return true;
  const rest = CONTINUATIVE.exec(bare)?.[1];
  return rest !== undefined && CLAUSE_END.test(rest) && !NEGATIVE.test(rest);
}

/**
 * Whether the text asks this task to resolve PR #prNumber's conflict.
 * NOTE: Allowlisted lead-in and ending; a sentence that points back at the work
 * and rules it out (「この作業は対象外」「これは別タスクで行う」) vetoes the whole text.
 *
 * @param text - Task title or description / タスクの題名か説明
 * @param prNumber - Target PR number / 対象 PR の番号
 * @returns true when it is this task's own request / 自タスクの依頼なら true
 */
export function namesConflictOf(text: string | null | undefined, prNumber: number): boolean {
  const source = text ?? '';
  if (source.split(SENTENCE_END).some((clause) => vetoes(clause, prNumber))) return false;
  for (const m of source.matchAll(new RegExp(String.raw`PR\s*#${prNumber}` + RESOLVES, 'g'))) {
    const at = m.index ?? 0;
    const head = source.slice(0, at).split(SENTENCE_END).pop() ?? '';
    const tail = source.slice(at + m[0].length).split(SENTENCE_END)[0] ?? '';
    if (LEAD_IN.test(head) && endsAffirmatively(tail)) return true;
  }
  return false;
}
