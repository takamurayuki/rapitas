/**
 * criteria-autofix
 *
 * The first layer of the check before a task starts (#1561): writing
 * mistakes that failed runs have proven costly are rewritten into a fixed
 * form, with no person and no model call. Only rules with a record behind
 * them belong here — anything less certain goes to the AI review and earns
 * its way in by being right there (docs/design/task-spec-writing.md).
 *
 * | rule | record | rewrite |
 * | unreachable | #1280, #1283 looped verify forever | kept, with the check for its kind added |
 * | whole_suite | #1498, #1542 | narrowed to the tests the change touches |
 * | no_unchanged_route | #1244 stopped after 6 repairs | the "nothing to change" ending added |
 * | unquoted_test_names | #1724 ran no test | each listed test file name backticked |
 * | prior_artifact | 9 times in 14 days (2026-12-08 to 12-22) | "research.md か verify.md に" — verify.md added beside the earlier artifact |
 *
 * Pure. Not responsible for writing the result (`intake-criteria-check.ts`).
 */
import {
  findCriterionIssues,
  findSpecIssues,
  replaceWholeTestDemand,
  reachableCheckClause,
  CHECK_CLAUSE_MARKER,
  QUOTED,
} from '../assistant/criteria-rules';
import { rewritePriorArtifact } from './prior-artifact-rule';

// NOTE: Removed the move to a "handoff" section (HANDOFF_CRITERION, handoffs,
// withHandoff): it silently dropped the core criteria of 1599 and 1600.

/** Added to a report-shaped task with no ending for "nothing needs changing". */
export const UNCHANGED_ROUTE_CRITERION =
  '直す必要がないと分かった場合は、verify.md に「## 結論: 修正不要」とその根拠を書いて完了とする';

// NOTE: The old clause said "every test that passed before still passes",
// which 1542's verifier read as "run the whole suite before and after" — a
// thousand files four at a time, with hung runs piling up (2026-11-28).
const BASELINE_CLAUSE =
  '（変更したファイルのテストと、変更したファイルを直接 import しているテストファイルが通ればよい。比較は、そのうち変更前からあるテストファイルを変更前のコードで1回だけ実行して行い、ディレクトリ全体やスイート全体は実行しない。変更前から落ちているテストは、件数と原因を verify.md に書く）';

/**
 * A criterion that names a test as its check is reachable, whatever it says
 * about CI, push or merge.
 *
 * NOTE: Without this, the unreachable rule moved the core criteria of 1599
 * and 1600 to the handoff because they described CI and merge behaviour —
 * each was checked by a test (2026-11-28).
 */
const NAMES_A_TEST =
  /テストで(示|確か|確認)|ユニットテスト|差し替えたテスト|\.test\.(ts|tsx|cjs|mjs|js)/;

/** One rewrite, for the record and the person. */
export interface CriteriaFix {
  rule:
    | 'unreachable'
    | 'whole_suite'
    | 'no_unchanged_route'
    | 'unquoted_test_names'
    | 'prior_artifact';
  before: string | null;
  after: string | null;
}

/** What {@link autoFixCriteria} reads. */
export interface AutoFixInput {
  title: string;
  description: string | null;
  acceptanceCriteria: string[];
  deliverable?: string | null;
  /**
   * The verification gate's own name scan. Passed in rather than imported: it
   * loads heavy modules, and this file is on every criteria write path.
   */
  scanNamedTests: NamedTestScanner;
}

/** The rewritten criteria and each change. */
export interface AutoFixResult {
  acceptanceCriteria: string[];
  changes: CriteriaFix[];
}

function scopeTestCriterion(text: string): string {
  if (!findCriterionIssues(text, 'jury').some((i) => i.code === 'whole_suite')) return text;
  const replaced = replaceWholeTestDemand(text);
  return replaced !== text ? replaced : `${text}${BASELINE_CLAUSE}`;
}

/**
 * Narrow every criterion that asks a whole suite to pass to the tests the
 * change touches; the others are returned as given. Idempotent.
 *
 * @param criteria - Acceptance criteria / 受け入れ条件
 * @returns The criteria with the scoped wording / 範囲を限った受け入れ条件
 */
export function scopeTestCriteria(criteria: readonly string[]): string[] {
  return criteria.map(scopeTestCriterion);
}

/** The part of `scanNamedTests` (agents/verification/named-tests.ts) read here. */
export type NamedTestScanner = (texts: string[]) => { names: string[]; rejected: string[] };

/** Backtick spans, whitespace and commas; the capture keeps them in the split. */
const DELIMITER_RE = /(`[^`\n]*`|\s+|[、，,])/;
const SEPARATOR_RE = /^[、，,]$/;

interface Piece {
  /** The piece as it will be written. */
  out: string;
  kind: 'sep' | 'space' | 'tick' | 'text';
  /** A name begins the piece / ends it, so a comma beside it may be replaced. */
  startsWithName: boolean;
  endsWithName: boolean;
}

const piece = (out: string, kind: Piece['kind'], starts = false, ends = false): Piece => ({
  out,
  kind,
  startsWithName: starts,
  endsWithName: ends,
});

/** True when the whole text is exactly one safe test file name. */
function isName(text: string, scan: NamedTestScanner): boolean {
  const found = scan([text]);
  return found.rejected.length === 0 && found.names.length === 1 && found.names[0] === text;
}

/** The single name inside a fragment and where it sits, or null. */
function findName(fragment: string, scan: NamedTestScanner): { at: number; name: string } | null {
  const { names, rejected } = scan([fragment]);
  if (names.length !== 1 || rejected.length > 0) return null;
  const name = names[0]!;
  const at = fragment.indexOf(name);
  // `./a.test.ts` would otherwise be split into ./`a.test.ts`
  if (at < 0 || /[./]$/.test(fragment.slice(0, at))) return null;
  return { at, name };
}

/** A backtick span: one name stays as is, a comma list is split into one span each. */
function tickPiece(span: string, scan: NamedTestScanner): Piece {
  const content = span.slice(1, -1);
  if (isName(content, scan)) return piece(span, 'tick', true, true);
  const parts = content.split(/[、，,]/).map((p) => p.trim());
  if (parts.length > 1 && parts.every((p) => isName(p, scan))) {
    return piece(parts.map((p) => `\`${p}\``).join(' / '), 'tick', true, true);
  }
  return piece(span, 'tick');
}

/**
 * Rewrite one unquoted segment, or null when it cannot be done without risking
 * a shortened name.
 */
function quoteSegment(segment: string, scan: NamedTestScanner): string | null {
  const original = scan([segment]);
  if (original.rejected.length === 0) return segment;

  const raw = segment.split(DELIMITER_RE).filter((t) => t !== '');
  const pieces: Piece[] = [];
  // The word so far: the text since the last whitespace or backtick span.
  let word = '';
  let namedInWord = false;
  for (const [i, token] of raw.entries()) {
    if (token.length > 1 && token.startsWith('`') && token.endsWith('`')) {
      pieces.push(tickPiece(token, scan));
    } else if (/^\s+$/.test(token)) {
      pieces.push(piece(token, 'space'));
    } else {
      // An unpaired backtick would pair with the ones added here.
      if (token.includes('`')) return null;
      const found = SEPARATOR_RE.test(token) ? null : findName(token, scan);
      if (!found) {
        pieces.push(piece(token, SEPARATOR_RE.test(token) ? 'sep' : 'text'));
        word += token;
        continue;
      }
      const { at, name } = found;
      const end = at + name.length;
      // NOTE: never shorten a longer name (`bad,ok.test.cjs`, task 1699 F1). The
      // first name of a word must pass with everything before it; a later one
      // must follow one comma that follows a bare name.
      if (namedInWord) {
        const left = pieces[pieces.length - 2];
        if (!SEPARATOR_RE.test(raw[i - 1]!) || !left?.endsWithName) return null;
      } else if (scan([word + token.slice(0, end)]).rejected.length > 0) {
        return null;
      }
      const out = `${token.slice(0, at)}\`${name}\`${token.slice(end)}`;
      pieces.push(piece(out, 'text', at === 0, end === token.length));
      word += token;
      namedInWord = true;
      continue;
    }
    word = '';
    namedInWord = false;
  }

  const result = joinPieces(pieces);
  const after = scan([result]);
  const kept = original.names.every((n) => after.names.includes(n));
  return after.rejected.length === 0 && kept ? result : null;
}

/** Join, turning each comma between two names (and its spaces) into ` / `. */
function joinPieces(pieces: Piece[]): string {
  const solid = pieces.filter((p) => p.kind !== 'space');
  const replaced = new Set(
    solid.filter(
      (p, i) => p.kind === 'sep' && solid[i - 1]?.endsWithName && solid[i + 1]?.startsWithName,
    ),
  );
  return pieces
    .map((p, i) => {
      if (replaced.has(p)) return ' / ';
      const beside = replaced.has(pieces[i - 1]!) || replaced.has(pieces[i + 1]!);
      return p.kind === 'space' && beside ? '' : p.out;
    })
    .join('');
}

/**
 * Backtick each test file name of a criterion whose names the scan refuses.
 * Text quoted with 「」 or 『』 is an example and is left alone. All or nothing:
 * if any part cannot be fixed safely, the criterion is returned as written.
 */
function quoteListedTestNames(text: string, scan: NamedTestScanner): string {
  const parts = text.split(QUOTED);
  const out = parts.map((part, i) => (i % 2 ? part : quoteSegment(part, scan)));
  return out.some((part) => part === null) ? text : out.join('');
}

/**
 * Rewrite the evidence-backed mistakes in a task's acceptance criteria.
 * No criterion is removed.
 *
 * @param spec - Title, description and the acceptance criteria / タスクの仕様
 * @returns The fixed criteria and the changes / 修正結果
 */
export function autoFixCriteria(spec: AutoFixInput): AutoFixResult {
  const out: string[] = [];
  const changes: CriteriaFix[] = [];

  for (const text of spec.acceptanceCriteria) {
    let next = scopeTestCriterion(text);
    if (next !== text) changes.push({ rule: 'whole_suite', before: text, after: next });
    // Judged on the original text: the clause added above must not decide it.
    const unreachable = findCriterionIssues(text, 'jury').some((i) => i.code === 'unreachable');
    if (unreachable && !NAMES_A_TEST.test(text) && !text.includes(CHECK_CLAUSE_MARKER)) {
      const before = next;
      next = `${before}${reachableCheckClause(text)}`;
      changes.push({ rule: 'unreachable', before, after: next });
    }
    const rewritten = rewritePriorArtifact(next);
    if (rewritten !== next) {
      changes.push({ rule: 'prior_artifact', before: next, after: rewritten });
      next = rewritten;
    }
    const quoted = quoteListedTestNames(next, spec.scanNamedTests);
    if (quoted !== next) {
      changes.push({ rule: 'unquoted_test_names', before: next, after: quoted });
      next = quoted;
    }
    out.push(next);
  }

  const specIssues = findSpecIssues({
    title: spec.title,
    description: spec.description,
    acceptanceCriteria: out,
    deliverable: spec.deliverable,
  });
  if (specIssues.some((i) => i.code === 'no_unchanged_route')) {
    out.push(UNCHANGED_ROUTE_CRITERION);
    changes.push({ rule: 'no_unchanged_route', before: null, after: UNCHANGED_ROUTE_CRITERION });
  }
  return { acceptanceCriteria: out, changes };
}
