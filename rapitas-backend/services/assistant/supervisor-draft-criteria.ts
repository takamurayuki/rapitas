/**
 * SupervisorDraftCriteria
 *
 * The completion criteria a supervisor-grade draft always files, and the two it
 * adds when the point of the task is that every target was handled (stop,
 * delete, clean up, reconcile — docs/lessons/task-criteria-writing.md). Pure;
 * used by the draft and again by the create route.
 */
import { MAX_CRITERIA } from './criteria-text';

// NOTE: the same wording as this repository's own task criteria (task 1590):
// "the changed files' tests and the tests that import them", compared once
// against the old code, never a whole directory. Kept as one criterion so the
// jury can check it.
export const TEST_SCOPE_CRITERION =
  '変更したファイルのテストと、変更したファイルを直接 import しているテストファイルが通る。比較は、そのうち変更前からあるテストファイルを変更前のコードで1回だけ実行して行い、ディレクトリ全体は実行しない';

/** The file-size rule (COMPONENT_SPLITTING_POLICY.md) as a criterion. */
export const SPLIT_CRITERION =
  '300行（テストは500行）を超えるファイルに触るときは、その行数以内に収まるように分割する';

/** Criteria every supervisor-grade draft carries, in this order. */
export const FIXED_CRITERIA = [TEST_SCOPE_CRITERION, SPLIT_CRITERION] as const;

/**
 * Success is what was confirmed, not what did not fail. Ends with how it is
 * checked, which the criteria writing rules require.
 */
export const COMPLETENESS_CRITERION =
  '成功は対象すべてを確かめられたときだけ、確かめられないものは失敗とすることをテストで示す';

/** The outcomes are fixed as a table test. */
export const CASE_TABLE_CRITERION =
  'ケースの表のテストが通る（1ケース1行で期待結果を固定し、正当な例外も表に入れる）';

/** The two criteria a targeted task gets, in this order. */
export const COMPLETENESS_CRITERIA = [COMPLETENESS_CRITERION, CASE_TABLE_CRITERION] as const;

/** Carried by every draft: a test once stopped the live backend (2026-12-02). */
export const ISOLATION_CAUTION =
  '本番の入口を通るテストは、本番のバックエンド・ポート 3000・3001・本物の GitHub に触れない';

/**
 * The fixed criteria first, then the added ones, then the rest, without
 * duplicates, at most ten.
 *
 * @param criteria - Criteria in any order / 完了条件
 * @param extra - Criteria to keep right after the fixed two / 固定の直後に置く追加の条件
 * @returns The list to file / 起票する完了条件
 */
export function withFixedCriteria(
  criteria: readonly string[],
  extra: readonly string[] = [],
): string[] {
  const head: string[] = [...FIXED_CRITERIA, ...extra];
  const rest = criteria.map((c) => c.trim()).filter((c) => c && !head.includes(c));
  return [...head, ...new Set(rest)].slice(0, MAX_CRITERIA);
}

const TARGET_WORD =
  /停止|削除|掃除|片付け|クリーンアップ|照合|突き合わせ|止め|止ま|消(?:す|し|さ|せ|そ)|消え(?=ない|ず|残)/g;
/** Phrases that contain a target word but mean something else. */
const NOT_TARGET = /歯止め|受け止め|引き止め|解消し|取り消し|打ち消し/g;
/** The words after describe a defect, so the negation is a symptom to fix. */
const DEFECT_CONTEXT =
  /不具合|問題|バグ|事象|症状|ので|のが|のを(?:直|修正|解消)|ことがあ|ことが多|残る|残って|残った/;
/** The words right after state a policy ("do not stop", "out of scope"). */
const POLICY_AFTER =
  /^(?:は(?:しない|行わない|範囲外|対象外)|(?:し|され|さ|れ|ら)?ない(?:よう(?:に(?!な)|な)|で|こと)|(?:せ|さ|ら)?ず)/;
/** `履歴は消さない`: a topic followed by nothing but the negation. */
const BARE_NEGATION = /^(?:し|され|さ|れ|ら)?ない[）)」\s]*$/;

/** Whether one clause names a thing to be stopped, deleted or reconciled. */
function clauseIsTargeted(clause: string): boolean {
  const ignored = [...clause.matchAll(NOT_TARGET)].map((m) => [m.index, m.index + m[0].length]);
  for (const match of clause.matchAll(TARGET_WORD)) {
    const start = match.index;
    if (ignored.some(([from, to]) => start >= from && start < to)) continue;
    const after = clause.slice(start + match[0].length);
    if (DEFECT_CONTEXT.test(after)) return true;
    if (POLICY_AFTER.test(after)) continue;
    if (clause.slice(0, start).includes('は') && BARE_NEGATION.test(after)) continue;
    return true;
  }
  return false;
}

/**
 * Whether the task's point is that every target was handled. Leans towards yes:
 * a missing criterion lets a wrong implementation pass.
 *
 * NOTE: A word list, so other phrasings (`終了させる`) are missed.
 *
 * @param texts - The task's own statement, not its background / タスク自身の文
 * @returns True when the two criteria are to be added / 2条件を足すか
 */
export function needsCompletenessCriteria(texts: readonly string[]): boolean {
  return texts.some((text) => text.split(/[。、\r\n]/).some(clauseIsTargeted));
}

/** A `## <name>` section up to the next heading; the body is group 1. */
function sections(names: string): RegExp {
  return new RegExp(
    String.raw`^##[^\S\r\n]*(?:${names})[^\S\r\n]*\r?$([\s\S]*?)(?=^#{1,6}\s|(?![\s\S]))`,
    'gm',
  );
}

/**
 * The `## 目的` and `## やること` sections of a description.
 *
 * @param description - A task description / タスク説明文
 * @returns Their bodies, joined / 節の本文
 */
export function taskStatementOf(description: string): string {
  return [...description.matchAll(sections('目的|やること'))].map((m) => m[1]).join('\n');
}

/**
 * A description without its `## 注意` section, for reading what sort of task it
 * is: the standing cautions use software words even for an errand.
 *
 * @param description - A task description / タスク説明文
 * @returns The description without the cautions / 注意を除いた説明文
 */
export function withoutCautionSection(description: string): string {
  return description.replace(sections('注意'), '').trim();
}

/**
 * The criteria the create route adds to a supervisor-grade draft. A criterion
 * the card already showed stays, even if the title was edited since.
 *
 * @param input - Title, description and the criteria sent / 題名・説明・送られた条件
 * @returns The two criteria, or none / 追加する2条件、または空
 */
export function completenessExtra(input: {
  title: string;
  description?: string;
  sent: readonly string[];
}): string[] {
  const shown = input.sent.some((c) =>
    (COMPLETENESS_CRITERIA as readonly string[]).includes(c.trim()),
  );
  const needed =
    shown || needsCompletenessCriteria([input.title, taskStatementOf(input.description ?? '')]);
  return needed ? [...COMPLETENESS_CRITERIA] : [];
}
