/**
 * entry-point-guidance
 *
 * Prompt text for the plan's `## 本番の入口` table: the planner's instruction, the
 * implementer's duty to write an entry-point test, and the verifier / diff-review
 * check that the test exists and fails when the component is removed. Not
 * responsible for reading the table (entry-point-table.ts).
 *
 * NOTE: Task 1819 found ~15 of 129 implementation bounces in 11/30–12/6 were wiring
 * misses: a component was built and unit-tested but never called from the production
 * entry (route, scheduler, workflow stage handler), or called differently.
 */
import {
  ENTRY_POINT_COLUMNS,
  ENTRY_POINT_HEADING,
  parseEntryPoints,
  type EntryPointRow,
} from './entry-point-table';

const [COL_PART, COL_ENTRY, COL_TEST] = ENTRY_POINT_COLUMNS;
const NA_JA = '該当なし（理由）';

const PLANNER_JA = `${ENTRY_POINT_HEADING}（必須）
plan.md に \`${ENTRY_POINT_HEADING}\` セクションを設け、新しく作る、または振る舞いを変える部品ごとに、本番でどの入口（ルート、スケジューラ、ワークフローの段階の処理など）から呼ばれるかを表で書いてください。

| ${COL_PART} | ${COL_ENTRY} | ${COL_TEST} |
| --- | --- | --- |

- 「${COL_ENTRY}」には、その部品を本番で実際に呼ぶ入口を、ファイルと関数まで書く。
- 「${COL_TEST}」には、その入口から呼んで部品の効果が出ることを確かめるテストの名前を書く（部品の単体テストとは別）。
- 既存の部品の振る舞いだけを変える計画（入口は変えない、割引条件・対象抽出条件・指示生成の出力を変えるなど）も、部品ごとに行を書く。入口が既存のものでも、その入口から呼んで変更の効果が出ることを確かめるテストを書く。
- \`${NA_JA}\` と書けるのは、本番のコード部品を作りも変えもしない計画（docs のみ、設定のみ、依存の更新のみ）だけで、「${COL_ENTRY}」に理由を1行で書く。見出しだけで表を省くことはできない。`;

const PLANNER_EN = `${ENTRY_POINT_HEADING} (REQUIRED)
Add a \`${ENTRY_POINT_HEADING}\` section to plan.md and list, as a table, for each component you create or whose behavior you change, which production entry point (route, scheduler, workflow stage handler, ...) calls it.

| ${COL_PART} | ${COL_ENTRY} | ${COL_TEST} |
| --- | --- | --- |

- In "${COL_ENTRY}", name the entry that really calls the component in production, down to file and function.
- In "${COL_TEST}", name the test that calls through that entry and shows the component's effect (separate from the component's unit test).
- A plan that only changes the behavior of an existing component (same entry, e.g. a discount rule, a job's target query, a prompt builder's output) still needs a row per component, with a test that calls through the (existing) entry and shows the change.
- Write \`該当なし（reason）\` (one line, in "${COL_ENTRY}") only when the plan creates or changes no production code component (docs-only, config-only, dependency-bump-only). A heading without the table is not accepted.`;

/**
 * Planner directive to write the entry-point table.
 *
 * @param language - Prompt language / プロンプトの言語
 * @returns The directive text / 指示文
 */
export function plannerEntryPointGuidance(language: string): string {
  return language === 'en' ? PLANNER_EN : PLANNER_JA;
}

const renderRows = (rows: EntryPointRow[]): string =>
  rows.map((r, i) => `${i + 1}. ${r.component} ← ${r.entry} （${r.test || '-'}）`).join('\n');

/**
 * Implementer section: one entry-point test per table row with RED confirmed. Always
 * non-empty, so a plan without a table (or null) still gets an instruction.
 *
 * @param plan - plan.md content, or null / plan.md の内容
 * @param language - Prompt language / プロンプトの言語
 * @returns The section text / セクション本文
 */
export function implementerEntryPointSection(
  plan: string | null | undefined,
  language: string,
): string {
  const en = language === 'en';
  const { status, rows } = parseEntryPoints(plan);
  if (status === 'ok') {
    return en
      ? `# Production entry points (${ENTRY_POINT_HEADING} in the plan)
Besides the component's unit test, for each row below write a test that calls the component through that row's production entry and shows its effect, and confirm RED for it (it must fail without the component wired in) before implementing. The review checks every row: a test that calls the component directly does not cover a row.

${renderRows(rows)}`
      : `# 本番の入口（計画の \`${ENTRY_POINT_HEADING}\`）
部品の単体テストとは別に、次の表の行ごとに、その行の本番の入口から呼んで部品の効果が出ることを確かめるテストを書き、実装の前に RED（部品をつなぐ前は落ちること）を確かめてください。審査は全行を確かめます。部品を直接呼ぶテストは、行を満たしたことになりません。

${renderRows(rows)}`;
  }
  if (status === 'invalid') {
    return en
      ? `# Production entry points\nThe plan's \`${ENTRY_POINT_HEADING}\` table is malformed (missing columns). Do not guess; if you create or change a component, find its production entry yourself and write at least one test through that entry, confirming RED.`
      : `# 本番の入口\n計画の \`${ENTRY_POINT_HEADING}\` の表の形式が不正です（列が足りません）。推測せず、部品を作る・変えるなら本番の入口を自分で特定し、その入口から通すテストを最低1つ書いて RED を確かめてください。`;
  }
  if (status === 'not-applicable') {
    return en
      ? `# Production entry points\nThe plan's \`${ENTRY_POINT_HEADING}\` marks no component needing wiring. If you add one anyway, add a row to the table first, then write a test through its entry and confirm RED.`
      : `# 本番の入口\n計画の \`${ENTRY_POINT_HEADING}\` は、つなぎ込みが要る部品なしです。部品を足すことになったら、表に行を足してから入口から通すテストを書き、RED を確かめてください。`;
  }
  return en
    ? `# Production entry points\nThe plan has no entry-point table (${ENTRY_POINT_HEADING}). If you create or change a component, find the production entry that calls it and write at least one test through that entry, confirming RED.`
    : `# 本番の入口\n計画に本番の入口の表が無い（\`${ENTRY_POINT_HEADING}\` なし）。部品を作る・変えるなら、それを呼ぶ本番の入口を特定し、その入口から通すテストを最低1つ書いて RED を確かめてください。`;
}

/**
 * Section for the verifier and the diff review: the table rows plus the duty to
 * check each row's entry-point test exists and fails without the component.
 * Empty unless the plan has rows that need one.
 *
 * @param plan - plan.md content, or null / plan.md の内容
 * @param language - Prompt language / プロンプトの言語
 * @param blocking - Make a missing test a blocking finding (diff review) / 欠けを blocking にする
 * @returns The section, or '' when there is nothing to check / セクション（無ければ空）
 */
export function entryPointReviewSection(
  plan: string | null | undefined,
  language: string,
  blocking = false,
): string {
  const { status, rows } = parseEntryPoints(plan);
  if (status !== 'ok') return '';
  const en = language === 'en';
  const tail = blocking
    ? en
      ? ' A row whose entry-point test is missing from the diff, or that still passes with the component removed, is a blocking finding (impact: blocking).'
      : ' 行の入口のテストが差分に無い、または部品を外しても落ちない場合は blocking（impact: blocking）として指摘してください。'
    : '';
  return en
    ? `### Production entry points (${ENTRY_POINT_HEADING} in the plan)
For each row below, check that a test calls the component through that production entry, and that the test fails when the component is removed. Report a row without such a test.${tail}

${renderRows(rows)}`
    : `### 本番の入口（計画の \`${ENTRY_POINT_HEADING}\`）
次の表の行ごとに、その本番の入口から部品を呼ぶテストがあり、部品を外すと落ちることを確かめ、無い行を指摘してください。${tail}

${renderRows(rows)}`;
}

/**
 * Append the entry-point check to the verifier instruction. Only a usable table
 * extends it; a missing, malformed or all-N/A table leaves the instruction unchanged.
 *
 * @param instruction - Verifier instruction so far / 検証役への指示
 * @param plan - plan.md content, or null / plan.md の内容
 * @param language - Prompt language / プロンプトの言語
 * @returns The instruction, extended when the plan has a table / 追記後の指示
 */
export function withEntryPointCheck(
  instruction: string,
  plan: string | null | undefined,
  language: string,
): string {
  const section = entryPointReviewSection(plan, language);
  if (section) return `${instruction}\n\n${section}`;
  // NOTE: A malformed table adds nothing (plan: only plans with usable rows widen the verifier's duty).
  return instruction;
}
