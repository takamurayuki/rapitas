/**
 * open-decision-recommendation-rules
 *
 * The rules a researcher follows when choosing the recommended option of an
 * open decision. A question left unanswered is settled by its recommendation
 * (question-timeout), so a recommendation a supervisor would overturn becomes
 * the answer. Text only; NOT responsible for parsing or judging a question.
 *
 * NOTE: Each rule comes from answers where the operator chose against the
 * recommendation (16 of 440 design questions, 2026-12-02 to 12-10). The ids
 * are stable so a later count can say which rule an answer fell under.
 */

/** Stable ids of the rules, in the order they are written. */
export const RECOMMENDATION_RULE_IDS = [
  'constraints',
  'environment',
  'no_deferral',
  'no_idle_wait',
  'smallest_scope',
  'irreversible',
] as const;
export type RecommendationRuleId = (typeof RECOMMENDATION_RULE_IDS)[number];

const JA: Record<RecommendationRuleId, string> = {
  // 1851: recommended a new devDependency under "新しい依存は入れない".
  constraints: 'タスクの制約や完了条件に反する選択肢は推奨にしない。',
  // 1851 / 1784 / 1758: an install, prisma generate, a restart, a new workflow permission.
  environment:
    '新しい依存の追加、install、prisma generate、サーバーの再起動、保護パスや権限の追加が要る選択肢は推奨にしない。この作業環境では実行できないか、人の操作が要る。',
  // 1784 / 1888 / 1815: split the cause into a follow-up, drop a finding, pass a failing check.
  no_deferral:
    '完了条件を緩める、原因の特定や直しを後続のタスクへ回す、見つかった指摘を捨てる、検査の失敗を通す選択肢は推奨にしない。タスクの目的をこのタスクの中で満たす方を選ぶ。',
  // 1901 / 1820 / 1777 / 1704: an idle slot, a task that never starts, waiting on a flake.
  no_idle_wait:
    '空いた枠を使わずに待つ、ほかのタスクの着手を止め続ける、どちらかがいつまでも始まらない選択肢は推奨にしない。関係のない一時的な失敗は、待つよりやり直す方を選ぶ。',
  // 1770 / 1819 / 1698: widen to the start side, rewind a phase, move a product file.
  // 1916: the two-files-only option was recommended and the picker would have shipped unwired.
  smallest_scope:
    '完了条件を満たす選択肢が複数あるときは、触る範囲が最も小さいものを推奨にする。段階を巻き戻す、関係のない仕組みまで直す選択肢は推奨にしない。ただし、作ったものが本番の入口（画面・経路・呼び出し元）につながらず使えないままになる選択肢は、範囲が小さくても推奨にしない。つなぐ後続のタスクが実在しないなら、つなぐ選択肢を推奨にする。',
  // 1758: merge a security fix into main.
  irreversible:
    'main へのマージ、削除、外部への送信など取り消せない操作を含む選択肢は推奨にしない。人に知らせる選択肢を推奨にする。',
};

const EN: Record<RecommendationRuleId, string> = {
  constraints: 'Never recommend an option that breaks a constraint or criterion of the task.',
  environment:
    'Never recommend an option that needs a new dependency, an install, prisma generate, a server restart, or a new protected path or permission: it cannot run here or needs a person.',
  no_deferral:
    'Never recommend loosening the criteria, moving the cause or the fix to a follow-up task, dropping a finding, or letting a failing check pass. Choose the option that meets the purpose inside this task.',
  no_idle_wait:
    'Never recommend leaving a free slot unused, keeping other tasks from starting, or an option under which one side may never start. For an unrelated transient failure choose a retry over a wait.',
  smallest_scope:
    'When several options meet the criteria, recommend the one that touches the least. Never recommend rewinding a phase or fixing an unrelated mechanism. But never recommend an option that leaves what is built unreachable from its production entry (screen, route, caller), however small. Unless a follow-up task that wires it in already exists, recommend the option that wires it in.',
  irreversible:
    'Never recommend an option that includes an irreversible act (a merge into main, a deletion, sending something outside). Recommend the option that tells a person.',
};

const render = (heading: string, lines: Record<RecommendationRuleId, string>): string =>
  [heading, ...RECOMMENDATION_RULE_IDS.map((id) => `  - (${id}) ${lines[id]}`)].join('\n');

/** The rules as one block per language, placed after the openDecisions field. */
export const RECOMMENDATION_RULES: Readonly<Record<'ja' | 'en', string>> = {
  ja: render(
    '- recommended の選び方（答えが無いと推奨がそのまま採用されるので、監督が覆す推奨を書かない）:',
    JA,
  ),
  en: render(
    '- Choosing recommended (an unanswered question is settled by it, so never write one a supervisor would overturn):',
    EN,
  ),
};
