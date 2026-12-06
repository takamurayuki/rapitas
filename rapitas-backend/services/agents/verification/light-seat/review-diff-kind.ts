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
const JSON_KEY_RE = /"((?:[^"\\]|\\.)*)"\s*:/g;

/**
 * Whether any contiguous change block removes a message key more often than it
 * adds it. Counted per block, not per patch: the same key name added in another
 * section must not cancel a removal here.
 */
function removesKeys(patch: string): boolean {
  const balance = new Map<string, number>();
  const blockRemoves = () => [...balance.values()].some((n) => n < 0);
  for (const line of patch.split('\n')) {
    // "\ No newline at end of file" sits between the two sides of one edit.
    if (line.startsWith('---') || line.startsWith('+++') || line.startsWith('\\')) continue;
    const delta = line.startsWith('-') ? -1 : line.startsWith('+') ? 1 : 0;
    if (delta === 0) {
      if (blockRemoves()) return true;
      balance.clear();
      continue;
    }
    for (const m of line.matchAll(JSON_KEY_RE)) {
      balance.set(m[1], (balance.get(m[1]) ?? 0) + delta);
    }
  }
  return blockRemoves();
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
  if (FRAGMENT_RE.test(path) && file.patch && !removesKeys(file.patch)) return 'message-fragment';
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
