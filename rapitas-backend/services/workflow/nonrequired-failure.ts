/**
 * nonrequired-failure
 *
 * Decides whether a verify.md's `failure` claim rests only on non-required CI
 * checks or on notes with no acceptance criterion behind them. Pure: the check
 * names and criteria come from verify-exemption-context.ts. Anything it cannot
 * decide is counted as a failure.
 */
import {
  checkVerifyClaim,
  parseVerifyClaim,
  reconcileSuccessClaim,
  type MeasuredVerification,
  type VerifyExemptionContext,
} from './verify-claim';
import { judgeCriteria } from './verify-claim-criteria';
import { collectNonpassingRows, stripNonEvidenceRegions } from './verify-scan-text';
import { isResolvedFailureLine } from './verify-resolved-failure';

/** The advisory CI caller whose children the gates file does not list by name. */
export const SECURITY_CALLER = 'security';

// NOTE: A report paraphrases a criterion; short cells and weak overlaps are not
// evidence of correspondence, and these bounds lean towards counting the row.
const MIN_CRITERION_CELL_CHARS = 6;
const MIN_CRITERION_OVERLAP = 0.6;

// 空白や Markdown 装飾で否定を見落とさない。全免除語に同じ境界を適用する。
const MARKER_GAP = '[\\s*`_]*';
const NOT_NEGATED_BEFORE =
  "(?<!\\b(?:not|never|no|[a-z]+n['’]t)[\\s*`_]+(?:(?:a|an|necessarily)[\\s*`_]+)?)";
// 「とは限らない」「と断定できない」などの留保も、免除の明示とは扱わない。
// 敬語・口語の否定を共通化し、引用した語への判断が曖昧なら数える側に倒す。
const NOT_NEGATED_AFTER =
  `${MARKER_GAP}(?:と(?:は|も|断定|判断|確認|認定|認め|言|い)|` +
  '(?:で(?:は|も)?|じゃ)(?:な|ありません|ございません))';
/** Phrases by which a row declares itself not a failure of this task. */
const EXEMPT_MARKER = new RegExp(
  NOT_NEGATED_BEFORE +
    '(?:' +
    [
      '無関係',
      '\\bunrelated\\b',
      '必須でない',
      '必須ではない',
      '非必須',
      '\\bnot[-\\s]+required\\b',
      '対応する(?:完了条件|受入条件|受入基準|受け入れ基準)(?:は|が)?なし',
      '既存の失敗',
      '\\bpre-existing\\s+failure\\b',
    ].join('|') +
    `)(?!${NOT_NEGATED_AFTER})`,
  'gi',
);
// "対応する完了条件なし" contains 完了条件, so markers are removed before this runs.
const CRITERION_REF = /(?:受入基準|受入条件|受け入れ基準|完了条件|基準|条件|\bac)\s*[-#]?\s*\d+/i;
const CRITERIA_SECTION = /受入|受け入れ|完了条件|acceptance\s+criteria/i;
const CRITERIA_TABLE = /受入|受け入れ|完了条件|基準|criteria/i;
const MARKED = /⚠️?|❌/;

// 免除語を含むだけの疑問・推測・未確認は宣言ではない。行内に留保があるときは
// 対象の語を特定できなくても安全側に倒す。実一覧で確認できた非必須名には適用しない。
const UNCERTAIN_NOTE =
  /[?？]|不明|未(?:確認|調査|検証|確定|判定)|要(?:確認|調査|検証)|可能性|疑い|かどうか|\b(?:whether|if|unknown|unclear|uncertain|unsure|unconfirmed|unverified|undetermined|pending|maybe|perhaps|possibly|probably|apparently|presumably|might|may|could|hardly|barely)\b|\bnot\s+(?:exactly|necessarily)\b|\b(?:not|never|\w+n['’]t)\s+(?:(?:yet|been|fully)\s+)*(?:confirmed|verified|established|determined)\b/i;
const TENTATIVE_SUFFIX = new RegExp(`^${MARKER_GAP}(?:か|なのか|だろう|らしい|と思|と推)`);

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const nfkc = (s: string) => s.normalize('NFKC').toLowerCase();
const withoutMarkers = (s: string) => s.replace(EXEMPT_MARKER, ' ');

/** Whether the row names the check, delimited so `security` never matches `rust-security`. */
function mentions(row: string, name: string): boolean {
  const re = `(?<![a-z0-9_-])${escapeRegExp(nfkc(name))}(?![a-z0-9_-])`;
  return new RegExp(re).test(nfkc(row));
}

function mentionsNonRequired(row: string, names: readonly string[]): boolean {
  return names.some((name) => {
    if (name !== SECURITY_CALLER) return mentions(row, name);
    // An everyday word: only `security / <child>` or a cell holding just the name.
    return (
      // The reported check name is spaced; `src/security/auth.ts` is a path, not a check.
      /(?<![a-z0-9_\-/.])security\s+\/\s+[a-z0-9]/i.test(row) ||
      row.split('|').some((cell) => cell.replace(/[`*\s]/g, '').toLowerCase() === name)
    );
  });
}

/**
 * Whether the row reports the bare caller itself: a cell holding just its name,
 * or the name in the check column. `<caller> / <child>` is a child's row, and a
 * note that merely mentions the caller beside another check is not.
 */
function reportsCaller(row: string, names: readonly string[]): boolean {
  const cells = nfkc(row)
    .replace(/[`*]/g, '')
    .split('|')
    .map((cell) => cell.replace(/^[-\s]*(?:⚠️?|❌)?/, '').trim());
  const checkCell = cells.find((cell) => cell !== '') ?? '';
  return names.some((name) => {
    // Not part of a path, a longer name, or a `<caller> / <child>` path.
    const bare = new RegExp(
      `(?<![a-z0-9_\\-/.])${escapeRegExp(nfkc(name))}(?![a-z0-9_\\-/]|\\.[a-z0-9]|\\s*/)`,
    );
    return cells.includes(nfkc(name)) || bare.test(checkCell);
  });
}

function refersToCriterionNumber(row: string): boolean {
  const text = withoutMarkers(row.normalize('NFKC'));
  if (CRITERION_REF.test(text)) return true;
  const head = text
    .replace(/^[|*>\s-]+/, '')
    .replace(/^(?:⚠️?|❌|✅)\s*/, '')
    .replace(/^[|*\s]+/, '');
  return /^#\d+(?!\d)/.test(head) || /^\d+(?!\d)\s*(?:[|.):]|$)/.test(head);
}

const letters = (s: string) => nfkc(s).replace(/[^\p{L}\p{N}]/gu, '');
const bigrams = (s: string) => Array.from({ length: s.length - 1 }, (_, i) => s.slice(i, i + 2));

function quotesCriterion(row: string, criteria: readonly string[]): boolean {
  const targets = criteria.map((c) => new Set(bigrams(letters(c))));
  return row.split('|').some((cell) => {
    const text = letters(withoutMarkers(cell));
    if (text.length < MIN_CRITERION_CELL_CHARS) return false;
    const grams = bigrams(text);
    return targets.some(
      (t) => grams.filter((g) => t.has(g)).length / grams.length >= MIN_CRITERION_OVERLAP,
    );
  });
}

/** Lines that sit in an acceptance-criteria section or table. */
function linesInCriteriaContext(lines: readonly string[]): Set<string> {
  const found = new Set<string>();
  const headings: Array<{ level: number; hit: boolean }> = [];
  let table: boolean | null = null;
  let fenced = false;
  for (const raw of lines) {
    const line = raw.trim();
    if (line.startsWith('```')) fenced = !fenced;
    const heading = fenced ? null : /^(#{1,6})\s+(.*)/.exec(line);
    if (heading) {
      const level = heading[1].length;
      while (headings.length > 0 && headings[headings.length - 1].level >= level) headings.pop();
      headings.push({ level, hit: CRITERIA_SECTION.test(withoutMarkers(heading[2])) });
      table = null;
      continue;
    }
    // The first row of a table is its header.
    if (!line.startsWith('|')) table = null;
    else table ??= CRITERIA_TABLE.test(withoutMarkers(line));
    if (table || headings.some((h) => h.hit)) found.add(line);
  }
  return found;
}

function everyFindingExempt(content: string, context: VerifyExemptionContext): boolean {
  // The remaining-work section is skipped by the row scan; a required failure
  // written only there must still count, so its heading is renamed first.
  const prepared = content.replace(/^(#{1,6}[ \t]*)残課題/gm, '$1未解決の残課題');
  const rows = collectNonpassingRows(prepared);
  if (rows.length === 0) return false;
  const lines = stripNonEvidenceRegions(prepared).split(/\r?\n/);
  const inCriteria = linesInCriteriaContext(lines);
  const namesRequired = (line: string) =>
    context.requiredNames.some((n) => mentions(line, n)) ||
    reportsCaller(line, context.blockedCallerNames ?? []);

  const rowExempt = (row: string): boolean => {
    if (inCriteria.has(row) || refersToCriterionNumber(row)) return false;
    if (quotesCriterion(row, context.criteria)) return false;
    // Order matters: wording never excuses a required check.
    if (namesRequired(row)) return false;
    if (mentionsNonRequired(row, context.nonRequiredNames)) return true;
    const text = nfkc(row).replace(/[*`_]/g, '');
    if (UNCERTAIN_NOTE.test(text)) return false;
    // 全免除語に共通の接尾辞判定。肯定語の一部だけを拾って疑問形を通さない。
    const markers = [...text.matchAll(EXEMPT_MARKER)];
    if (markers.some((match) => TENTATIVE_SUFFIX.test(text.slice(match.index + match[0].length)))) {
      return false;
    }
    return markers.length > 0;
  };
  if (!rows.every(rowExempt)) return false;

  // Headings, quotes and verdict lines are not rows; they must not hide a failure.
  const collected = new Set(rows);
  return !lines.some((raw) => {
    const line = raw.trim();
    if (!MARKED.test(line) || collected.has(line) || isResolvedFailureLine(line)) return false;
    return namesRequired(line) || refersToCriterionNumber(line);
  });
}

/**
 * Whether a `failure` claim may pass: the cited job meets every condition a
 * success claim would need, no criterion is unmet, and every non-passing row is
 * exempt.
 *
 * @param content - verify.md body. / verify.md 本文
 * @param measured - Measured job and exemption context. / 実測と免除の判定材料
 * @returns false whenever anything is unknown. / 判定できなければ false
 */
export function isNonRequiredOnlyFailure(
  content: string,
  measured: MeasuredVerification | undefined,
): boolean {
  const context = measured?.exemption;
  const job = measured?.job;
  if (!context || !job) return false;
  if (checkVerifyClaim(content, measured).kind !== 'failure-claim') return false;
  const parsed = parseVerifyClaim(content);
  if (parsed.kind !== 'ok') return false;
  // An unmet criterion is this task's own failure, whatever the failing rows say.
  const criteria = judgeCriteria('failure', parsed.claim.criteria, job.acceptanceCriteria);
  if (criteria.kind !== 'ok' || criteria.unmet.length > 0) return false;
  const asSuccess = { ...parsed.claim, overall: 'success' as const };
  if (reconcileSuccessClaim(asSuccess, job).kind !== 'accepted') return false;
  return everyFindingExempt(content, context);
}
