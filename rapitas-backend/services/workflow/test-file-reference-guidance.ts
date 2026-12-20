/**
 * test-file-reference-guidance
 *
 * Planner prompt text on how to cite a test file in plan.md so the test gate
 * can run it. Does not parse plans; the gate's reader is named-tests.ts.
 */

// NOTE: named-tests.ts reads a backticked `*.test.*` token as a test to run and
// strips `:line` but not `:line-line`, so a ranged citation is an unresolvable
// name and no test starts. Three tasks stopped on it on 2026-12-18 (1946, 1993,
// 1996), each until a person asked for a plan revision.
const PLANNER_JA = [
  '# テストファイルの書き方',
  'テストファイルに行番号や行の範囲を付けない。バッククォートの中に書いたテストファイルの名前は、検査が「実行するテスト」として読みます。`src/validate.test.ts:70-75` のように行の範囲を付けると、名前を解決できず、テストが 1 件も起動しないまま自己確認が落ちます。',
  '行を示したいときは、バッククォートの外に文で書いてください（例: `src/validate.test.ts` の 70〜75 行）。テスト以外のファイルの行番号は、これまでどおり書いて構いません。',
].join('\n');

const PLANNER_EN = [
  '# How to cite a test file',
  'Never attach a line number or a line range to a test file. The test gate reads a backticked test file name as a test to run; a ranged form such as `src/validate.test.ts:70-75` cannot be resolved, so no test starts and the self-check fails.',
  'To point at lines, write them outside the backticks (e.g. `src/validate.test.ts`, lines 70-75). Line numbers on non-test files are fine as before.',
].join('\n');

/**
 * Planner instruction: cite test files by name only.
 *
 * @param language - Prompt language / プロンプトの言語
 * @returns The section text / セクション本文
 */
export function plannerTestFileReferenceGuidance(language: string): string {
  return language === 'en' ? PLANNER_EN : PLANNER_JA;
}
