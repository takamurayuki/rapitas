/**
 * boundary-conditions-guidance
 *
 * Prompt text for the plan's `## 境界条件` table: the planner's instruction,
 * the implementer's row-by-row test duty, and the verifier / diff-review
 * check that each row has a test. Not responsible for reading the table
 * (boundary-conditions-table.ts) or for deciding whether a task needs one.
 *
 * NOTE: 220 verification bounces in 11/30–12/6 (task 1819) were dominated by
 * missed boundaries (~40): PID reuse, Japanese netstat output, full/half-width
 * mixes, 4+ digit counts read as run ids, same-timestamp ordering. Each round
 * found one more boundary, so the plan now lists them up front.
 */
import {
  BOUNDARY_COLUMNS,
  BOUNDARY_HEADING,
  parseBoundaryConditions,
  type BoundaryRow,
} from './boundary-conditions-table';

/** Viewpoints the planner must consider; shared by every role's wording. */
export const BOUNDARY_VIEWPOINTS: ReadonlyArray<{ ja: string; en: string }> = [
  { ja: '空・0件・null の入力', en: 'empty / zero / null input' },
  { ja: '上限と下限ちょうど', en: 'exact upper and lower limits' },
  { ja: '同時に起きる操作・二重実行', en: 'concurrent operations and double runs' },
  { ja: '順序（同時刻・遅れて届く応答）', en: 'ordering (same timestamp, late responses)' },
  {
    ja: '文字の種類（全角半角・大小・合字）',
    en: 'character kinds (full/half width, case, ligatures)',
  },
  {
    ja: 'プラットフォームの違い（Windows / Linux、日本語版の出力）',
    en: 'platform differences (Windows / Linux, localized output)',
  },
  { ja: '失敗と時間切れ', en: 'failure and timeout' },
];

const [COL_IN, COL_OUT, COL_TEST] = BOUNDARY_COLUMNS;
const NA_JA = '該当なし（理由）';

const PLANNER_JA = `${BOUNDARY_HEADING}（必須）
plan.md に \`${BOUNDARY_HEADING}\` セクションを設け、実装が破れやすい境界を表で洗い出してください。実装者はこの表の行ごとにテストを書きます。

| ${COL_IN} | ${COL_OUT} | ${COL_TEST} |
| --- | --- | --- |

検討する観点（タスクに当てはまるものを行にする）:
${BOUNDARY_VIEWPOINTS.map((v) => `- ${v.ja}`).join('\n')}

- 当てはまらない観点も省かず、観点を「${COL_IN}」に、「${COL_OUT}」に \`${NA_JA}\` と書く（理由は1行）。
- 当てはまる行の「${COL_TEST}」には、実装で書くテストの名前を書く。
- 表全体が当てはまらない場合も、見出しの下に \`対象なし（理由）\` と書く。`;

const PLANNER_EN = `${BOUNDARY_HEADING} (REQUIRED)
Add a \`${BOUNDARY_HEADING}\` section to plan.md and list, as a table, the boundaries the implementation is most likely to break. The implementer writes one test per row.

| ${COL_IN} | ${COL_OUT} | ${COL_TEST} |
| --- | --- | --- |

Viewpoints to consider (make a row for each that applies):
${BOUNDARY_VIEWPOINTS.map((v) => `- ${v.en}`).join('\n')}

- Do not skip a viewpoint that does not apply: put it in "${COL_IN}" and write \`該当なし (reason)\` (one line) in "${COL_OUT}".
- For an applicable row, name the test the implementer will write in "${COL_TEST}".
- If nothing applies at all, write \`対象なし (reason)\` under the heading.`;

/**
 * Planner directive to write the boundary-conditions table.
 *
 * @param language - Prompt language / プロンプトの言語
 * @returns The directive text / 指示文
 */
export function plannerBoundaryGuidance(language: string): string {
  return language === 'en' ? PLANNER_EN : PLANNER_JA;
}

const renderRows = (rows: BoundaryRow[]): string =>
  rows.map((r, i) => `${i + 1}. ${r.condition} → ${r.expected} （${r.test || '-'}）`).join('\n');

/**
 * Implementer section: one test per table row, RED confirmed per row. Always
 * non-empty, so a plan without a table still gets an instruction.
 *
 * @param plan - plan.md content, or null / plan.md の内容
 * @param language - Prompt language / プロンプトの言語
 * @returns The section text / セクション本文
 */
export function implementerBoundarySection(
  plan: string | null | undefined,
  language: string,
): string {
  const en = language === 'en';
  const { status, rows } = parseBoundaryConditions(plan);
  if (status === 'ok') {
    return en
      ? `# Boundary conditions (${BOUNDARY_HEADING} in the plan)
Write one test per row below and confirm RED for each row against the old code before implementing it. If you find a boundary the table lacks, add a row to the table first, then write its test.

${renderRows(rows)}`
      : `# 境界条件（計画の \`${BOUNDARY_HEADING}\`）
次の表の行ごとにテストを1つ以上書き、実装の前に行ごとに RED（旧実装で落ちること）を確かめてください。表に無い境界を実装中に見つけたら、表に行を足してからテストを書いてください。

${renderRows(rows)}`;
  }
  if (status === 'invalid') {
    return en
      ? `# Boundary conditions\nThe plan's \`${BOUNDARY_HEADING}\` table is malformed (missing columns). Do not guess; list the boundaries yourself (${BOUNDARY_VIEWPOINTS.map((v) => v.en).join('; ')}) and write a test with RED per boundary.`
      : `# 境界条件\n計画の \`${BOUNDARY_HEADING}\` の表の形式が不正です（列が足りません）。推測せず、自分で境界（${BOUNDARY_VIEWPOINTS.map((v) => v.ja).join('、')}）を洗い出し、境界ごとにテストと RED を確かめてください。`;
  }
  if (status === 'not-applicable') {
    return en
      ? `# Boundary conditions\nThe plan's \`${BOUNDARY_HEADING}\` marks every viewpoint 該当なし; no row-by-row tests are required up front. If you find a boundary while implementing, add a row to the table first, then write its test and confirm RED for that row.`
      : `# 境界条件\n計画の \`${BOUNDARY_HEADING}\` は全て該当なしです。最初から求められる行ごとのテストはありません。実装中に境界を見つけたら、表に行を足してからテストを書き、その行の RED（旧実装で落ちること）を確かめてください。`;
  }
  return en
    ? `# Boundary conditions\nThe plan has no boundary table (${BOUNDARY_HEADING}). List the boundaries yourself (${BOUNDARY_VIEWPOINTS.map((v) => v.en).join('; ')}) and write a test with RED per boundary.`
    : `# 境界条件\n計画に境界条件の表が無い（\`${BOUNDARY_HEADING}\` なし）。自分で境界（${BOUNDARY_VIEWPOINTS.map((v) => v.ja).join('、')}）を洗い出し、境界ごとにテストと RED を確かめてください。`;
}

/**
 * Section for the verifier and the diff review: the table rows plus the duty
 * to check each row has a test. Empty unless the plan has rows that need one.
 *
 * @param plan - plan.md content, or null / plan.md の内容
 * @param language - Prompt language / プロンプトの言語
 * @returns The section, or '' when there is nothing to check / セクション（無ければ空）
 */
export function boundaryReviewSection(plan: string | null | undefined, language: string): string {
  const { status, rows } = parseBoundaryConditions(plan);
  if (status !== 'ok') return '';
  return language === 'en'
    ? `### Boundary conditions (${BOUNDARY_HEADING} in the plan)
Check each row below: does a test exist for it, and does it pass? Report a row without a test. When you bounce on a boundary the table lacks, name its viewpoint (e.g. ${BOUNDARY_VIEWPOINTS[0].en}) in your notes so the next plan can add it.

${renderRows(rows)}`
    : `### 境界条件（計画の \`${BOUNDARY_HEADING}\`）
次の表の行ごとにテストがあるか、通るかを確かめ、テストが無い行を指摘してください。表に無い境界で差し戻すときは、その観点（例: ${BOUNDARY_VIEWPOINTS[0].ja}）を検証メモに残し、次の計画で表に足せるようにしてください。

${renderRows(rows)}`;
}

/**
 * Append the boundary check to the verifier instruction. A malformed table is
 * flagged rather than skipped; a missing or all-N/A table leaves it unchanged.
 *
 * @param instruction - Verifier instruction so far / 検証役への指示
 * @param plan - plan.md content, or null / plan.md の内容
 * @param language - Prompt language / プロンプトの言語
 * @returns The instruction, extended when the plan has a table / 追記後の指示
 */
export function withBoundaryCheck(
  instruction: string,
  plan: string | null | undefined,
  language: string,
): string {
  const section = boundaryReviewSection(plan, language);
  if (section) return `${instruction}\n\n${section}`;
  if (parseBoundaryConditions(plan).status !== 'invalid') return instruction;
  return language === 'en'
    ? `${instruction}\n\n### Boundary conditions\nThe plan's \`${BOUNDARY_HEADING}\` table is malformed; report that, and check boundary tests from the diff yourself.`
    : `${instruction}\n\n### 境界条件\n計画の \`${BOUNDARY_HEADING}\` の表の形式が不正です。その旨を指摘し、境界のテストは差分から自分で確かめてください。`;
}
