/**
 * plan-file-tokens
 *
 * Decides whether a token scraped from plan prose names a file. Not
 * responsible for reading plans — collectPlanFiles passes each token in.
 */

// A bare token (no folder) counts as a file only with one of these extensions.
// NOTE: parsePlanFiles also returns dotted prose such as `mock.module` and
// `process.env`; read as files they made every two plans that mention them
// refuse each other (2026-11-27, 5 of 8 parallel refusals were `mock.module`).
const FILE_EXTENSION_RE =
  /\.(?:[cm]?[jt]sx?|json|jsonc|md|mdx|prisma|sql|ya?ml|toml|css|scss|html|rs|sh|ps1|lock|txt|svg|png|example)$/i;

// Tools a plan runs but never edits. Every plan quotes the test command
// `node ../scripts/run-checked.cjs ...`, so as a file it made every pair overlap.
const EXECUTED_ONLY_RE = /(?:^|\/)scripts\/run-checked\.cjs$/;

// NOTE: question.md / research.md / plan.md / verify.md are WorkflowFile rows,
// not files on disk. A bare mention made the recheck gate hold 1584 with
// `question.md` as its overlap (2026-11-28, concern #16278). Only the folderless
// name is dropped, so a real `docs/x/plan.md` still counts.
const WORKFLOW_RECORD_RE = /^(?:question|research|plan|verify)\.md$/i;

/**
 * Whether a token is the bare name of a workflow record (not a file).
 *
 * @param path - Normalised token / 正規化した語
 * @returns true for a folderless question/research/plan/verify.md / ワークフローの記録名か
 */
export function isWorkflowRecordName(path: string): boolean {
  return WORKFLOW_RECORD_RE.test(path);
}

/**
 * Whether a normalised plan token is likely a real file path.
 *
 * @param path - Token from the plan / 計画から拾った語
 * @returns true for a path with a folder or a known file extension / ファイルらしいか
 */
export function isLikelyFile(path: string): boolean {
  if (EXECUTED_ONLY_RE.test(path)) return false;
  if (isWorkflowRecordName(path)) return false;
  return path.includes('/') || FILE_EXTENSION_RE.test(path);
}
