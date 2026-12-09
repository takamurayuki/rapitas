/**
 * bounce-group-rules
 *
 * Which transitions count as a bounce, and which of task 1819's groups each one
 * belongs to, decided by fixed rules over its cause and metadata only (no model,
 * no artifact reads). Not responsible for reading or counting rows.
 */

/** Task 1819's groups (a)-(f), in table order; (f) is shown as unclassified. */
export const BOUNCE_GROUPS = [
  'handover',
  'implementation',
  'spec',
  'environment',
  'report',
  'unclassified',
] as const;

export type BounceGroup = (typeof BOUNCE_GROUPS)[number];

export const BOUNCE_GROUP_LABELS: Record<BounceGroup, string> = {
  handover: '引き継ぎの抜け',
  implementation: '実装の欠陥',
  spec: '仕様・完了条件のあいまいさ',
  environment: '環境・検査',
  report: '検証の書き方の誤り',
  unclassified: '未分類',
};

/** Causes that are always a bounce (task 1819's denominator). */
export const BOUNCE_CAUSES: readonly string[] = ['verify_repair', 'plan_revision_requested'];

/** A bounce only when it stopped the task; a passed one is shown separately. */
export const FOLLOW_UP_CAUSE = 'adversarial_review_follow_up';

/**
 * 人が判定を上書きした遷移. Only for rows whose human verdict cannot be read from
 * the record. Never grow this list in place of a rule: the same record shape in
 * another transition follows the rules.
 */
export const HUMAN_OVERRIDDEN_TRANSITIONS: ReadonlyMap<
  number,
  { group: BounceGroup; source: string; reason: string }
> = new Map([
  [
    29879,
    {
      group: 'unclassified',
      source: 'task 1819 verify.md §統合結果 4 の (f)（#29879、1714）と §統合結果 9',
      reason:
        '検査の欠陥か担当の誤りかを決める証拠が足りないと人が判定した。記録の形は (d) の tests-not-run と同じ',
    },
  ],
]);

/** The columns the classification reads. */
export interface ClassifiableRow {
  id: number;
  cause: string;
  meta: Record<string, unknown>;
}

export interface Classification {
  group: BounceGroup;
  /** What the rules alone said, kept even when a human override applies. */
  ruleGroup: BounceGroup;
  overridden: boolean;
}

const text = (v: unknown): string => (typeof v === 'string' ? v : '');

// A word right before one of these did not happen. 「テストがない」 is a finding
// itself, so a bare ない is not in the list.
const NEGATION =
  /^\s*(?:(?:は|も)ない|(?:は|も)?(?:ありません|なかった|していない|していなかった))/;

/** Whether the pattern occurs at least once without being negated right after. */
function mentions(value: string, pattern: RegExp): boolean {
  const global = new RegExp(pattern.source, 'g');
  return [...value.matchAll(global)].some(
    (m) => !NEGATION.test(value.slice(m.index + m[0].length)),
  );
}

// Plan-decision conflict question answered with "fix the plan to match the decision".
const HANDOVER_QUESTION = /^質問「計画をどうするか」/;
const HANDOVER_CHOICE = /選択: 決定どおりに計画を直す/;
// Another task landed underneath the plan.
const PREMISE_CHANGED = /取り込み済み|の取り込み[^。\n]{0,40}(?:のあと|後)で/;
const CHECK_OR_ENVIRONMENT =
  /(?<![A-Za-z])CI(?![A-Za-z])|必須検査|テストの実行|型検査エラー|承認の仕組み/;
const REVIEW_FEEDBACK = /差分レビュー|レビューの?指摘|検証の指摘|差し戻し|反例/;
const ANSWERED_QUESTION = /^質問「/;

function classifyRevision(meta: Record<string, unknown>): BounceGroup {
  const instruction = text(meta.instruction);
  // The question and the chosen option only: the free answer text wanders.
  const heading = instruction.split('回答本文:')[0] ?? '';
  if (HANDOVER_QUESTION.test(heading) && HANDOVER_CHOICE.test(heading)) return 'handover';
  if (mentions(heading, PREMISE_CHANGED)) return 'unclassified';
  if (meta.routingReason === 'criteria_change') return 'spec';
  if (mentions(heading, CHECK_OR_ENVIRONMENT)) return 'environment';
  if (mentions(heading, REVIEW_FEEDBACK)) return 'implementation';
  return ANSWERED_QUESTION.test(heading) ? 'spec' : 'unclassified';
}

const DIFF_REVIEW = /^差分レビュー不合格/;
const CHECK_DEFECT =
  /^verify-claim tests-not-run|test ran=false failed=0 passed=unmeasured|^verify\.md is corrupted/;
// The verify gate's fixed headlines, including the one used before 2026-12.
const CLAIMED_FAILURE =
  /^verify\.md (?:claims failure|explicitly reports a failed or partial overall verdict)/;
const SELF_CONTRADICTION = /^verify\.md self-contradicts:/;
// Task 1819 (c): the criterion points at an artifact the implementer cannot write.
const UNREACHABLE_CRITERION = /research(?:に|へ|:\d)/;
// Task 1819 (e): the report counted something the criteria never asked for.
const REPORT_MISTAKE =
  /対応する受入条件なし|成功claim不成立|画面確認(?:が)?なし|全体の確認がない|\(Advisory\)[^»]*無関係/;
const OUTSIDE_THE_CHANGE =
  /基準コード|変更前(?:HEAD|の対照)|変更前、1回|既存失敗|cancelled|環境起因|指定SHA[^»]{0,40}(?:failure|失敗)|指定SHAに失敗|実行間変動|ログ不在/;

function hasGatingFinding(findings: unknown): boolean {
  let value = findings;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value) as unknown;
    } catch {
      return false;
    }
  }
  return Array.isArray(value) && value.some((f) => (f as { gating?: unknown })?.gating === true);
}

function classifyRepair(meta: Record<string, unknown>): BounceGroup {
  const reason = text(meta.reason);
  if (DIFF_REVIEW.test(reason) || hasGatingFinding(meta.findings)) return 'implementation';
  if (CHECK_DEFECT.test(reason) || reason.includes('«overall=failure; test ran=false')) {
    return 'environment';
  }
  // Decided by the headline alone: the quoted report lines can say anything.
  if (SELF_CONTRADICTION.test(reason)) return 'report';
  if (mentions(reason, UNREACHABLE_CRITERION)) return 'spec';
  if (mentions(reason, REPORT_MISTAKE)) return 'report';
  if (mentions(reason, OUTSIDE_THE_CHANGE)) return 'environment';
  return CLAIMED_FAILURE.test(reason) ? 'implementation' : 'unclassified';
}

/**
 * Whether a transition counts as a bounce.
 *
 * @param cause - Transition cause / 原因
 * @param meta - Parsed metadata / メタデータ
 * @returns True for a bounce cause or a follow-up that stopped the task / 差し戻しか
 */
export function isBounceRow(cause: string, meta: Record<string, unknown>): boolean {
  if (cause === FOLLOW_UP_CAUSE) return meta.outcome === 'stopped';
  return BOUNCE_CAUSES.includes(cause);
}

/**
 * Sort one bounce into a group; the first matching rule wins.
 *
 * @param row - Bounce transition / 差し戻しの遷移
 * @returns Final group, the rule verdict and whether a person overrode it / 群と上書きの有無
 */
export function classifyBounce(row: ClassifiableRow): Classification {
  let ruleGroup: BounceGroup;
  if (row.cause === 'plan_revision_requested') ruleGroup = classifyRevision(row.meta);
  // A follow-up that stopped the task carries diff-review findings.
  else if (row.cause === FOLLOW_UP_CAUSE) ruleGroup = 'implementation';
  else ruleGroup = classifyRepair(row.meta);

  const override = HUMAN_OVERRIDDEN_TRANSITIONS.get(row.id);
  return {
    group: override?.group ?? ruleGroup,
    ruleGroup,
    overridden: override !== undefined,
  };
}
