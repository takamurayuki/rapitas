/**
 * verify-repeat-reason
 *
 * Pure helpers that decide whether the SAME rejection reason has been handed back
 * several times in a row, ignoring values that change with every run (task 1797:
 * 1733 was bounced 9 times for one reason differing only by runId).
 * Not responsible for DB access or for recording the cutoff.
 */
import { isFirstMethodReview, stripJuryRepairAppendix } from './jury-repair-reason';

/**
 * Consecutive identical reasons (current included) that stop the loop. Fixed on purpose: reusing
 * RAPITAS_VERIFY_NONCONVERGENCE_THRESHOLD would let a value of 1 stop on the first rejection.
 */
export const REPEATED_REASON_LIMIT = 3;

/** Longest slice of the repeated reason copied into the stop message. */
const MAX_DETAIL_REASON_CHARS = 500;

type Replacements = ReadonlyArray<[RegExp, string]>;

/** Run ids, replaced everywhere: a UUID is per-run even inside a path. */
const UUID_VALUES: Replacements = [
  // The second branch catches an id cut short by the 120-char evidence quote.
  [/\b[0-9a-f]{8}-(?:[0-9a-f]{4}(?:-[0-9a-f-]{0,22})?|[0-9a-f]{0,3}(?=»|$))/gi, '<uuid>'],
  // A cut before the 8th char leaves no UUID shape, so only a fragment in an id position counts.
  [/\b(job|runId|job found is)(\s+)[0-9a-f-]{1,36}(?=»|$)/g, '$1$2<uuid>'],
];

/**
 * A value is replaced only when it is a whole word: touching a name character, directly or across
 * one dot, makes it part of a file name, path or identifier, which tells two findings apart. This
 * is a rule on the surroundings, so it needs no list of extensions. `a..b` ranges stay two words.
 */
const NAME_CHAR = String.raw`[\w\\/@+~-]`;
const WORD_START = String.raw`(?<!${NAME_CHAR}\.?)(?<!(?<!\.)\.)`;
// The second branch is a name that goes on in Japanese up to its extension (`<value>テスト.md`);
// Japanese prose after a value has no extension, so it still counts as a word end.
const WORD_END = String.raw`(?!\.?${NAME_CHAR}|[\u3040-\u30ff\u4e00-\u9fff]+\.[A-Za-z0-9])`;

const wholeWord = (source: string, flags = 'g') =>
  new RegExp(`${WORD_START}(?:${source})${WORD_END}`, flags);

/**
 * Run and job ids need not be UUIDs, so whatever stands in an id position and holds a digit is
 * per-run. The position decides, not the shape: a bare number elsewhere stays a count.
 */
const ID_TOKEN = String.raw`(?=[A-Za-z0-9_-]*\d)`;
const ID_TAIL = String.raw`[A-Za-z0-9_-]+(?:\.\d+)*${WORD_END}`;
const afterKeyword = (keyword: string, token = `${ID_TOKEN}${ID_TAIL}`) =>
  new RegExp(String.raw`(${keyword})(["'\s:=#]+)${token}`, 'gi');

const ID_VALUES: Replacements = [
  [
    afterKeyword(
      String.raw`(?:run|job|execution|session)[ _-]?id|(?:ジョブ|実行)\s?ID|job found is`,
    ),
    '$1$2<id>',
  ],
  [afterKeyword(String.raw`\b(?:job|execution)|ジョブ`), '$1$2<id>'],
  // Bare `run` also counts things (`run 3 times`), so only a long token is an id there.
  [afterKeyword(String.raw`\brun`, `(?=[A-Za-z0-9_-]{4})${ID_TOKEN}${ID_TAIL}`), '$1$2<id>'],
  // CI URLs. Six digits or more, so a short numbered directory stays part of its path.
  [/(\/(?:runs|jobs?)\/)\d{6,}(?![\w.])/g, '$1<id>'],
];

/**
 * Other per-run values, applied in this order. Counts, exit codes, PR numbers and gate names are
 * deliberately kept: a changing count means the implementer is making progress.
 */
const TIME_VALUES: Replacements = [
  [
    wholeWord(
      String.raw`\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?`,
    ),
    '<time>',
  ],
  // Three parts only, so a `file.ts:12:34` position is not read as a clock time.
  [wholeWord(String.raw`\d{1,2}:\d{2}:\d{2}(?:\.\d+)?`), '<time>'],
  [wholeWord(String.raw`\d+(?:\.\d+)?[hm]\s?(?:\d+(?:\.\d+)?[ms]\s?)*\d+(?:\.\d+)?[ms]`), '<dur>'],
  [
    wholeWord(String.raw`\d+(?:\.\d+)?\s?(?:ms|seconds|sec|s|minutes|min|ミリ秒|秒|分間|時間)`),
    '<dur>',
  ],
];

const SHA_VALUES: Replacements = [
  // The keyword already marks the value, so only the end needs the whole-word check.
  [
    new RegExp(String.raw`\b(sha|revision|commit)([\s:=]+)[0-9a-f]{4,40}${WORD_END}`, 'gi'),
    '$1$2<sha>',
  ],
  // Letters AND digits required, so a long plain number stays a count.
  [wholeWord(String.raw`(?=[0-9a-f]*[a-f])(?=[0-9a-f]*\d)[0-9a-f]{7,40}`), '<sha>'],
];

function replaceAll(text: string, replacements: Replacements): string {
  return replacements.reduce((t, [pattern, value]) => t.replace(pattern, value), text);
}

/**
 * Reduce a rejection reason to the part that is comparable across runs.
 *
 * @param reason - Repair-bounce reason / 差し戻し理由
 * @returns Comparable text, or null when nothing is left / 比較用の文（空なら null）
 */
export function normalizeRepairReason(reason: string): string | null {
  // Order matters: times go before ids (`run 2026-...`), ids before the sha shape.
  const normalized = replaceAll(stripJuryRepairAppendix(reason), [
    ...UUID_VALUES,
    ...TIME_VALUES,
    ...ID_VALUES,
    ...SHA_VALUES,
  ])
    .replace(/\s+/g, ' ')
    .trim();
  return normalized || null;
}

/** Verdict of the same-reason-in-a-row check. */
export interface RepeatedReasonVerdict {
  /** True when the loop must stop. / 打ち切るか */
  cutoff: boolean;
  /** The current reason without its jury appendix (when cutoff). / 繰り返した理由 */
  repeatedReason?: string;
  /** Length of the consecutive run, current included (when cutoff). / 連続回数 */
  count?: number;
}

/**
 * Count how many times in a row the current reason has now been given.
 *
 * @param current - Reason about to trigger a bounce / 今回の理由
 * @param priorSequence - Prior reasons of the window, oldest first; null (unreadable row) breaks
 *          the run / 過去の理由（古い順、null は連続を切る）
 * @returns Verdict / 判定
 */
export function detectRepeatedReason(
  current: string,
  priorSequence: ReadonlyArray<string | null>,
): RepeatedReasonVerdict {
  const key = normalizeRepairReason(current);
  if (key === null) return { cutoff: false };
  // NOTE: Same one-time grace as the other detectors: the first method review in the window
  // must reach the implementer (task 1547 R2).
  const readable = priorSequence.filter((r): r is string => r !== null);
  if (isFirstMethodReview(current, readable)) return { cutoff: false };

  let count = 1;
  for (let i = priorSequence.length - 1; i >= 0; i--) {
    const prior = priorSequence[i];
    if (prior === null || normalizeRepairReason(prior) !== key) break;
    count++;
  }
  if (count < REPEATED_REASON_LIMIT) return { cutoff: false };
  return { cutoff: true, repeatedReason: stripJuryRepairAppendix(current), count };
}

/**
 * The stop message shown to the person and stored on the cutoff row.
 *
 * @param repeatedReason - Reason without its appendix / 繰り返した理由
 * @param count - Length of the consecutive run / 連続回数
 * @returns Message / 停止文
 */
export function buildRepeatedReasonDetail(repeatedReason: string, count: number): string {
  return (
    `同じ理由の検証の差し戻しが${count}回続いたため、残りの回数を使わず止めました。` +
    '実装者の修正では解消できない可能性があります。' +
    `繰り返した理由: ${repeatedReason.slice(0, MAX_DETAIL_REASON_CHARS)}`
  );
}
