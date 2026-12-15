/**
 * task-commit-subject
 *
 * Builds the commit subjects the system writes for a task so they pass the
 * repository's commitlint `subject-case` rule. Task titles are mostly Japanese,
 * but one that starts with an English word ("Tauri …", "CI …") or has no
 * lowercase letter at all ("API と UI") is read as sentence-case or upper-case
 * and the commit is refused — task 1792 was blocked that way (2026-12-05).
 * They are also cut to the header length commitlint accepts: task 1875 was blocked
 * by a 102-character header (2026-12-09).
 * Not responsible for the PR title, which keeps the task title as written.
 */

/** Longest header `@commitlint/config-conventional` accepts (`header-max-length`). */
export const MAX_COMMIT_HEADER_CHARS = 100;

/**
 * Cut a commit header to the length commitlint accepts, marking the cut with an ellipsis.
 *
 * @param header - Full first line of the commit message / コミットメッセージの1行目
 * @returns The header, at most {@link MAX_COMMIT_HEADER_CHARS} long / 上限以内の見出し
 */
export function fitCommitHeader(header: string): string {
  if (header.length <= MAX_COMMIT_HEADER_CHARS) return header;
  // commitlint counts UTF-16 units, so the cut is made in units; a pair split by it is dropped whole.
  const head = header.slice(0, MAX_COMMIT_HEADER_CHARS - 1).replace(/[\uD800-\uDBFF]$/, '');
  return `${head.trimEnd()}…`;
}

const LEADING_WORD = /^[A-Z][A-Za-z0-9.+-]*/;
const FIRST_UPPER_WORD = /[A-Z][A-Za-z0-9.+-]*/;

/**
 * Lowercase only as much of a task title as commitlint needs: a leading English
 * word, and otherwise the first English word of a title with no lowercase letter.
 *
 * @param title - Task title / タスクのタイトル
 * @returns Title safe for a commit subject / コミット件名に使えるタイトル
 */
export function commitSafeTitle(title: string): string {
  let safe = title.replace(LEADING_WORD, (w) => w.toLowerCase());
  if (/[A-Z]/.test(safe) && safe === safe.toUpperCase()) {
    safe = safe.replace(FIRST_UPPER_WORD, (w) => w.toLowerCase());
  }
  return safe;
}

/**
 * The `feat(task-N): <title>` subject the workflow commits a task's work with.
 *
 * @param taskId - Task id / タスクID
 * @param title - Task title / タスクのタイトル
 * @returns Commit subject / コミット件名
 */
export function taskCommitSubject(taskId: number, title: string): string {
  return fitCommitHeader(`feat(task-${taskId}): ${commitSafeTitle(title)}`);
}
