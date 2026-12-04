/**
 * review-criteria
 *
 * The one place the review criteria live: the diff-review rubric, the
 * severity / impact definitions, and the scenario perspectives a change is
 * probed with. The diff review, the implementer's self-check (and its cheap
 * self-review) and the verifier all render their text from these constants, so
 * the three judge a change by the same yardstick (task 1583). Pure text and
 * classification; no I/O and no verdict logic (see
 * adversarial-diff-review-verdict.ts).
 */

/**
 * Closed vocabulary for the kind of a finding (task 1547). A closed list keeps
 * the label stable across review rounds, so the same kind failing the same
 * criterion again can be detected (jury-repair-reason.ts).
 */
export const FINDING_KINDS = [
  'input_coverage',
  'logic_error',
  'missing_test',
  'data_integrity',
  'security',
  'concurrency',
  'error_handling',
  'contract_mismatch',
  'scope',
  'other',
] as const;

/** The kind vocabulary as shown to a judge. */
export const FINDING_KIND_LIST = FINDING_KINDS.join(' | ');

/** The diff-review rubric bullets (moved verbatim from adversarial-diff-review-prompt.ts). */
export const REVIEW_RUBRIC_ITEMS: readonly string[] = [
  '要件充足: 各受入基準/計画の意図を実際に満たしているか（未実装・部分実装・的外れを検出）',
  '正しさ: 明確なバグ・ロジック誤り・エッジケース未処理・型/契約違反',
  '安全性: 機密情報の混入、危険な操作、インジェクション等',
  '範囲: 計画外の不要・破壊的変更が混ざっていないか',
  '省略の扱い: 差分に「変更ファイル一覧」がある場合、その一覧が変更の全量。[省略]マーカーで本文が切れているファイルを「未実装」と断定しない（表示上の制約であり、実装の欠落ではない）',
  '**未変更の扱い**: 変更ファイル一覧に現れないファイルは「このタスクが変更しなかった」ことだけを意味し、「目的の状態にない」ことは意味しない。**既に目的の状態にあったため変更が不要だった**可能性が常にある。同様に、ファイルがディレクトリ配下へ移り barrel で再エクスポートされた場合、それを参照する import 文字列は変わらないのが正常であり、import が不変であることは移動していない根拠にならない。差分外のファイルが未完了だと述べる場合は「要確認:」に留め、verdict には反映しないこと',
];

/** What blocker / major / minor mean — shared by every role that classifies a finding. */
export const SEVERITY_DEFINITION =
  'severity の基準: blocker＝受入基準を満たさない・明確なバグ・セキュリティ問題で、このまま出せない。major＝要件の一部未達や意味的な欠陥で修正が必要。minor＝軽微な改善・好みの問題（修正を要求しない）。';

/** What blocking / follow_up mean (the sub-bullets are kept apart for the exact diff-review layout). */
export const IMPACT_DEFINITION_HEAD =
  '**impact**（完了を止めるか）は、その誤りが本番で起きたときの影響だけで決める。受入基準に当たるか、計画どおりか、severity がいくつかでは決めない（それらは別の欄が扱う）。';
export const IMPACT_DEFINITION_ITEMS: readonly string[] = [
  'blocking: データの破壊・消失、作業やタスクの合否・完了の判定を誤らせる、安全・セキュリティ、取り返しがつかない操作、機能そのものが動かない（呼ばれない・落ちる・結果が出ない）。',
  'follow_up: 機能は動き、結果の精度だけが足りないもの。推定・分類・集計・ヒューリスティックの取りこぼしや誤りで、誤っても影響が限定的で後から直せるもの（例: 週に1件余分な懸念が出る、1件の起票が漏れる）。受入基準に当たる指摘でも、影響がこの範囲なら follow_up。follow_up の指摘は完了を止めず、後続の懸念として起票される。',
  '迷ったら blocking。blocker は常に blocking。',
];

/** The perspectives every acceptance criterion is probed with (scenario table columns). */
export const SCENARIO_PERSPECTIVES = [
  'main',
  'ordering',
  'read_failure',
  'boundary',
  'real_call',
  'duplicate',
] as const;

/** One scenario perspective. */
export type ScenarioPerspective = (typeof SCENARIO_PERSPECTIVES)[number];

/** Human-readable label of each perspective, per language. */
export const PERSPECTIVE_LABELS: Record<ScenarioPerspective, { ja: string; en: string }> = {
  main: { ja: '本来の動作（受入条件そのもの）', en: 'the criterion itself (main path)' },
  ordering: {
    ja: '順番の入れ替わり・割り込み（確認と操作の間、遅れて届く応答、重なる操作）',
    en: 'ordering and interleaving (between a check and the act, a late reply, overlapping operations)',
  },
  read_failure: {
    ja: '読み取りの失敗（照会・DB・ファイル・外部呼び出しが失敗したときの撤退と残る状態）',
    en: 'read failure (a lookup, DB, file or external call failing, and the state left behind)',
  },
  boundary: {
    ja: '境目の値（空・0件・null、上限・下限ちょうど、1件だけ、同じ時刻）',
    en: 'boundary values (empty, zero, null, exactly at a limit, a single item, equal timestamps)',
  },
  real_call: {
    ja: '本物の呼び出し（変更した関数を呼ぶすべての経路で実際に効くか）',
    en: 'the real call (does it take effect on every path that calls the changed function)',
  },
  duplicate: {
    ja: '二重に起きること（同じ操作・保存・完了が2回起きたとき）',
    en: 'it happening twice (the same operation, save or completion run twice)',
  },
};

// NOTE: Checked in this order — a reason naming both "twice" and "failure" is
// about the duplicate, and an interleaving reason often also names a lookup.
const PERSPECTIVE_CUES: ReadonlyArray<readonly [ScenarioPerspective, RegExp]> = [
  ['duplicate', /二重|重複|2回|２回|冪等|再送|twice|duplicat|idempot/i],
  ['ordering', /順番|順序|入れ替|割り込|競合|同時|並行|直後|race|interleav|concurren|order/i],
  ['read_failure', /読み取り|照会|取得に失敗|失敗|読めない|撤退|read fail|lookup|fetch fail|fail/i],
  ['boundary', /境目|境界|上限|下限|ちょうど|0件|空|null|boundar|limit|empty|edge/i],
  ['real_call', /経路|呼び出し|呼ぶ|配線|本物|call site|caller|wiring|real call/i],
];

/**
 * Classify a free-text finding or bounce reason into one perspective.
 *
 * @param text - A finding summary or bounce reason / 指摘や差し戻し理由の文
 * @returns The perspective it belongs to (`main` when no cue matches) / 該当する観点
 */
export function classifyPerspective(text: string): ScenarioPerspective {
  for (const [perspective, cue] of PERSPECTIVE_CUES) if (cue.test(text)) return perspective;
  return 'main';
}

/** One row of the scenario table. */
export interface ScenarioRow {
  /** Stable id `AC{n}-{perspective}` — independent of wording and round. */
  id: string;
  criterionIndex: number;
  criterion: string;
  perspective: ScenarioPerspective;
}

/**
 * Build the scenario table from the acceptance criteria — the same rows feed
 * the implementer's self-check and the verifier's first round.
 *
 * @param criteria - Acceptance criteria in order / 受入条件（順序どおり）
 * @returns One row per criterion × perspective / 受入条件×観点の行
 */
export function buildScenarioRows(criteria: readonly string[]): ScenarioRow[] {
  const rows: ScenarioRow[] = [];
  criteria.forEach((raw, i) => {
    const criterion = raw.trim();
    if (!criterion) return;
    for (const perspective of SCENARIO_PERSPECTIVES) {
      rows.push({
        id: scenarioId(i + 1, perspective),
        criterionIndex: i + 1,
        criterion,
        perspective,
      });
    }
  });
  return rows;
}

/**
 * The stable id of one scenario.
 *
 * @param criterionIndex - 1-based criterion number / 受入条件の番号（1始まり）
 * @param perspective - The perspective / 観点
 * @returns `AC{n}-{perspective}` / 場面ID
 */
export function scenarioId(criterionIndex: number, perspective: ScenarioPerspective): string {
  return `AC${criterionIndex}-${perspective}`;
}

/**
 * The diff review's rubric section, byte-identical to the pre-1583 prompt.
 *
 * @returns The `## 評価観点（ルーブリック）` block / ルーブリックの節
 */
export function renderDiffReviewRubric(): string {
  return ['## 評価観点（ルーブリック）', ...REVIEW_RUBRIC_ITEMS.map((s) => `- ${s}`)].join('\n');
}

/**
 * The diff review's output rules after the findings line, byte-identical to the pre-1583 prompt.
 *
 * @returns The severity / evidence / verdict / kind / impact rules / 判定規則の行
 */
export function renderDiffReviewJudgingRules(): string {
  return [
    `- ${SEVERITY_DEFINITION}`,
    '- **evidence は必須**。差分の中の具体的な箇所（`path/to/file.ts:42` か、差分行の引用）を書く。差分に根拠を示せない疑義は evidence を空にし、summary を「要確認:」で始める（判定には使われず、記録だけ残る）。「管轄外:」の基準も同様に summary の先頭に付けて記録する。',
    '- verdict は findings と一致させる: evidence 付きの blocker か major が1件でもあれば "fail"、それ以外（minor・要確認・管轄外だけ、または指摘なし）は "pass"。',
    '- 各 finding の criterion には、対応する受入基準があれば必ず「受入基準N」を書く。summary の文頭に「受入基準N:」を付けてもよい。どの受入基準にも当たらない major は、このタスクの合否には使われず、別タスクとして起票される（blocker は受入基準の外でも不合格になる）。',
    `- **kind**（指摘の種類）は次の語彙から1つ選ぶ: ${FINDING_KIND_LIST}。否定・活用形・言い換え・語順・言語違いの取りこぼしは input_coverage。どれにも当たらなければ other。`,
    '- **examples**（同種の反例）: 1件見つけたら、同じ種類で差分のコードがまだ誤る入力・ケースをできるだけ挙げる（最大10件、1件1行）。例: 否定の取りこぼしなら、過去形・丁寧形・英語・別の語の後ろの否定をそれぞれ1件ずつ。実装者は1回の差し戻しで種類全体を直すため、反例の列挙を惜しまない。',
    `- ${IMPACT_DEFINITION_HEAD}`,
    ...IMPACT_DEFINITION_ITEMS.map((s) => `  - ${s}`),
    '- follow_up でも、evidence 付きの major なら verdict は "fail" と書く（合否の調整は集計側が行う）。',
  ].join('\n');
}

/**
 * The perspective bullets for one language.
 *
 * @param language - Output language / 出力言語
 * @returns One `- id: label` line per perspective / 観点ごとの行
 */
export function renderPerspectiveList(language: 'ja' | 'en'): string {
  return SCENARIO_PERSPECTIVES.map((p) => `- \`${p}\`: ${PERSPECTIVE_LABELS[p][language]}`).join(
    '\n',
  );
}

/**
 * Render scenario rows as a markdown table (the verifier fills 判定 and 根拠).
 *
 * @param rows - Rows from {@link buildScenarioRows} / 場面の行
 * @returns Markdown table, or '' when there are no rows / 表（行が無ければ空）
 */
export function renderScenarioTable(rows: readonly ScenarioRow[]): string {
  if (rows.length === 0) return '';
  // Cut before escaping so the cap never splits an escape sequence.
  const esc = (s: string) =>
    s.replace(/\r?\n/g, ' ').slice(0, 120).replace(/\\/g, '\\\\').replace(/\|/g, '\\|');
  return [
    '| 場面ID | 受入条件 | 観点 |',
    '| --- | --- | --- |',
    ...rows.map((r) => `| ${r.id} | ${esc(r.criterion)} | ${r.perspective} |`),
  ].join('\n');
}

/**
 * The criteria block for the cheap self-review: the same rubric, severity and
 * impact the diff review uses, plus the scenario perspectives.
 *
 * @returns Criteria text for the self-review prompt / 自己レビュー用の基準
 */
export function renderSelfReviewCriteria(): string {
  return [
    renderClassificationCriteria(),
    '',
    '## 場面の観点（各指摘の perspective にどれか1つを書く）',
    renderPerspectiveList('ja'),
  ].join('\n');
}

// NOTE: Task 1583 F3 — the one rendering of the classification basis (rubric,
// severity, impact) every role receives. The texts exist in Japanese only, so
// the English renderings embed the same text: two versions would not be "the
// same criteria". The diff review keeps its own layout (renderDiffReviewRubric /
// renderDiffReviewJudgingRules) built from the same constants.
function renderClassificationCriteria(): string {
  return [
    renderDiffReviewRubric(),
    '',
    '## 指摘の分類（差分のレビューと同じ基準）',
    `- ${SEVERITY_DEFINITION}`,
    `- ${IMPACT_DEFINITION_HEAD}`,
    ...IMPACT_DEFINITION_ITEMS.map((s) => `  - ${s}`),
  ].join('\n');
}

/**
 * The criteria block the implementer's self-check reads.
 *
 * @param language - Output language / 出力言語
 * @returns Perspectives and the classification basis / 観点と分類の基準
 */
export function renderImplementerCriteria(language: 'ja' | 'en'): string {
  return language === 'ja'
    ? `- 場面の観点（検証の担当・差分のレビューと同じ一覧）:\n${indent(renderPerspectiveList('ja'))}\n- 指摘の分類（差分のレビューと同じ基準）: ${SEVERITY_DEFINITION}\n- 差分のレビューが使う評価観点と分類の基準（そのまま）:\n\n${renderClassificationCriteria()}\n\n`
    : `- Scenario perspectives (the same list the verifier and the diff review use):\n${indent(renderPerspectiveList('en'))}\n- Finding severity (the diff review's own definition): ${SEVERITY_DEFINITION}\n- The diff review's rubric and classification basis, verbatim:\n\n${renderClassificationCriteria()}\n\n`;
}

/**
 * The criteria block the verifier reads with its scenario table.
 *
 * @param language - Output language / 出力言語
 * @returns Perspectives and the classification basis / 観点と分類の基準
 */
export function renderVerifierCriteria(language: 'ja' | 'en'): string {
  return language === 'ja'
    ? `### 場面の観点（実装の担当・差分のレビューと同じ一覧）\n${renderPerspectiveList('ja')}\n\n### 評価観点と分類の基準（差分のレビューと同じもの）\n${renderClassificationCriteria()}`
    : `### Scenario perspectives (the same list the implementer and the diff review use)\n${renderPerspectiveList('en')}\n\n### Rubric and classification basis (the diff review's own text)\n${renderClassificationCriteria()}`;
}

function indent(block: string): string {
  return block
    .split('\n')
    .map((l) => `  ${l}`)
    .join('\n');
}
