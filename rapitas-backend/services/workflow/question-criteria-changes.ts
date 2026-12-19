/**
 * Question Criteria Changes
 *
 * Reads the `criteriaChanges` item of a question option and decides, without any
 * read or write, how it applies to the task's completion criteria (task 2059),
 * and whether an unattended answer may adopt it (never, task 2065).
 * Not responsible for writing the criteria, and never guesses a change from the
 * option's wording.
 */
import type { ParsedQuestionOption } from './question-options-parser';

/** One line of the completion criteria to replace; both are the full text. */
export interface CriteriaChange {
  from: string;
  to: string;
}

/** Why the changes of the selected options cannot be applied. / 適用できない理由 */
export type CriteriaChangeFailure = 'invalid_shape' | 'from_not_found' | 'conflicting_changes';

/** What the selected options do to the current criteria. */
export type CriteriaChangePlan =
  | { kind: 'none' }
  | { kind: 'apply'; next: string[]; changes: CriteriaChange[] }
  | { kind: 'fail'; reason: CriteriaChangeFailure; missing: string[] };

const isText = (value: unknown): value is string => typeof value === 'string' && !!value.trim();

/**
 * Read the raw `criteriaChanges` value of one option. A malformed value is kept
 * as a flag rather than dropped, so it is never adopted as "no change".
 *
 * @param option - Raw option object from `json:options`. / 解析前の選択肢
 * @returns The fields to add to the parsed option. / 解析結果に足す項目
 */
export function readCriteriaChanges(option: Record<string, unknown>): {
  criteriaChanges?: CriteriaChange[];
  criteriaChangesInvalid?: true;
} {
  if (!('criteriaChanges' in option)) return {};
  const raw = option.criteriaChanges;
  if (!Array.isArray(raw) || raw.length === 0) return { criteriaChangesInvalid: true };
  const changes: CriteriaChange[] = [];
  for (const item of raw) {
    const { from, to } = (item ?? {}) as { from?: unknown; to?: unknown };
    if (!isText(from) || !isText(to)) return { criteriaChangesInvalid: true };
    if (changes.some((c) => c.from === from)) return { criteriaChangesInvalid: true };
    changes.push({ from, to });
  }
  return { criteriaChanges: changes };
}

/**
 * Whether the option asks to rewrite the criteria, readable or not.
 *
 * @param option - Parsed option. / 選択肢
 * @returns True when `criteriaChanges` was given. / 項目があれば true
 */
export function hasCriteriaChanges(option: ParsedQuestionOption): boolean {
  return !!option.criteriaChanges || option.criteriaChangesInvalid === true;
}

/**
 * Apply the changes of the selected options to the current criteria, all at
 * once against the ORIGINAL list: one missing or conflicting line changes nothing.
 *
 * @param options - The selected options. / 選ばれた選択肢
 * @param current - Current acceptance criteria, normalised. / 現在の完了条件（正規化済み）
 * @returns The plan. / 適用内容
 */
export function planCriteriaChanges(
  options: ParsedQuestionOption[],
  current: string[],
): CriteriaChangePlan {
  if (!options.some(hasCriteriaChanges)) return { kind: 'none' };
  if (options.some((o) => o.criteriaChangesInvalid)) {
    return { kind: 'fail', reason: 'invalid_shape', missing: [] };
  }
  const replacements = new Map<string, string>();
  for (const { from, to } of options.flatMap((o) => o.criteriaChanges ?? [])) {
    if (replacements.has(from) && replacements.get(from) !== to) {
      return { kind: 'fail', reason: 'conflicting_changes', missing: [] };
    }
    replacements.set(from, to);
  }
  const missing = [...replacements.keys()].filter((from) => !current.includes(from));
  if (missing.length) return { kind: 'fail', reason: 'from_not_found', missing };
  return {
    kind: 'apply',
    next: current.map((line) => replacements.get(line) ?? line),
    changes: [...replacements].map(([from, to]) => ({ from, to })),
  };
}

/**
 * Whether an unattended answer may adopt these recommendations: rewriting the
 * criteria, or a `criteria` impact without a rewrite, waits for a person.
 *
 * @param options - The recommended options. / 推奨の選択肢
 * @returns False when a person has to answer. / 人の回答が要るなら false
 */
export function judgeCriteriaAutoAdopt(options: ParsedQuestionOption[]): boolean {
  // NOTE: Task 2065 — a readable `from` no longer allows adoption, so the current criteria are
  // not an input; an unreadable `criteriaChanges` counts as a rewrite too.
  return !options.some((o) => o.planImpact === 'criteria' || hasCriteriaChanges(o));
}
