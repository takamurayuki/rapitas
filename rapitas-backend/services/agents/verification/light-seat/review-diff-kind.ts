/**
 * review-diff-kind
 *
 * Sorts the files of a reviewed diff into kinds and says whether machine checks
 * are enough for the whole diff. Pure. Not responsible for choosing seats
 * (light-seat-run.ts) or for protected-path enforcement elsewhere.
 *
 * NOTE: The light side is an allow list. Mistaking code for a light kind is the
 * dangerous direction, so anything unrecognised is 'code'.
 */
import { PROTECTED_DIR_RE, PROTECTED_PREFIX_RE } from '../../../workflow/protected-path-patterns';
import { isCoverageTestFile } from '../coverage-test-files';
import { isGeneratedArtifact } from '../generated-artifact-paths';

export type ReviewDiffKind =
  | 'protected'
  | 'code'
  | 'generated'
  | 'test'
  | 'message-fragment'
  | 'docs';

/** The fields of a structured diff entry the classification reads. */
export interface ReviewDiffFile {
  filename: string;
  status: string;
  patch?: string | null;
}

export interface ReviewDiffClassification {
  /** True only for a non-empty diff with no code and no protected file. */
  machineSufficient: boolean;
  /** Files per kind (kinds with no file are absent). */
  kinds: Partial<Record<ReviewDiffKind, number>>;
}

/** Agent rule documents and the knowledge base change how gates behave. */
const RULE_DOC_RE = /(^|\/)(\.claude\/|docs\/ai-kb\/|(agents|claude)\.md$)/;
const FRAGMENT_RE = /(^|\/)rapitas-frontend\/messages\/fragments\/(ja|en)\/[^/]+\.json$/;
/** One whole line holding exactly one string entry: indentation, key, value. */
const STRING_ENTRY_RE =
  /^([ \t]*"(?:[^"\\]|\\.)*")[ \t]*:[ \t]*"(?:[^"\\]|\\.)*"[ \t]*,?[ \t]*\r?$/;

/**
 * Whether an edit to an existing fragment only changes string entries in place,
 * keeping every key it touches.
 *
 * NOTE: A patch does not show which object a key belongs to, so a key removed in
 * one object and added in another (same block, same name) cannot be told from a
 * value edit by counting names. Instead every changed line must be a single
 * string entry (or blank): then no brace, array or nesting line changed, the
 * removed and added entries of one contiguous block sit between the same context
 * lines — in the same object — and per-block balance by indentation + key is
 * exact. Anything else is 'code'.
 */
function editsStringEntriesOnly(patch: string): boolean {
  const balance = new Map<string, number>();
  let changed = 0;
  const blockRemoves = () => [...balance.values()].some((n) => n < 0);
  for (const line of patch.split('\n')) {
    // "\ No newline at end of file" sits between the two sides of one edit.
    if (line.startsWith('---') || line.startsWith('+++') || line.startsWith('\\')) continue;
    const delta = line.startsWith('-') ? -1 : line.startsWith('+') ? 1 : 0;
    if (delta === 0) {
      if (blockRemoves()) return false;
      balance.clear();
      continue;
    }
    const body = line.slice(1);
    if (body.trim() === '') continue;
    const entry = STRING_ENTRY_RE.exec(body);
    if (!entry) return false;
    changed += 1;
    balance.set(entry[1], (balance.get(entry[1]) ?? 0) + delta);
  }
  return changed > 0 && !blockRemoves();
}

/** A new file removes nothing; an edit must keep every key it touches. */
function isLightFragmentChange(file: ReviewDiffFile): boolean {
  if (!file.patch) return false;
  return file.status === 'added' || editsStringEntriesOnly(file.patch);
}

/**
 * Classify one changed file. The first matching rule wins.
 *
 * @param file - Structured diff entry / 差分の1件
 * @returns Its kind; 'code' when no light rule matches / 種別
 */
export function classifyDiffFile(file: ReviewDiffFile): ReviewDiffKind {
  const path = file.filename.replace(/\\/g, '/');
  const lower = path.toLowerCase();
  if (PROTECTED_DIR_RE.test(lower) || PROTECTED_PREFIX_RE.test(lower) || RULE_DOC_RE.test(lower)) {
    return 'protected';
  }
  // A deleted or renamed test / document cannot be confirmed by running checks.
  if (file.status !== 'added' && file.status !== 'modified') return 'code';
  if (path.includes(' => ') || path.includes(' -> ')) return 'code';
  if (isGeneratedArtifact(path)) return 'generated';
  if (isCoverageTestFile(path)) return 'test';
  if (FRAGMENT_RE.test(path) && isLightFragmentChange(file)) return 'message-fragment';
  return lower.endsWith('.md') ? 'docs' : 'code';
}

/**
 * Classify a whole diff.
 *
 * @param files - Structured diff entries / 構造化差分
 * @returns Per-kind counts and whether machine checks suffice / 種別の件数と判定
 */
export function classifyReviewDiff(files: readonly ReviewDiffFile[]): ReviewDiffClassification {
  const kinds: ReviewDiffClassification['kinds'] = {};
  for (const file of files) {
    const kind = classifyDiffFile(file);
    kinds[kind] = (kinds[kind] ?? 0) + 1;
  }
  return { machineSufficient: files.length > 0 && !kinds.code && !kinds.protected, kinds };
}
