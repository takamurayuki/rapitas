/**
 * docs-only-files
 *
 * File-level judgement of "this change is documentation only", the file-side
 * counterpart of looksLikeTrivialTask's documentation/README exemption (that
 * one reads the task text and cannot see files). Not responsible for running
 * any check; see check-catalog/docs-checks.ts.
 *
 * NOTE: Config and dependency files are deliberately NOT documentation here:
 * they cannot be told from code by name, and a docs check is no substitute
 * for tests on them. One such file in a change keeps the test requirement.
 */

/** Documentation formats. `.txt` is excluded: requirements.txt is a dependency list. */
export const DOC_EXTENSIONS: readonly string[] = ['.md', '.mdx', '.rst', '.adoc'];

/** Extensionless documentation files, matched by base name. */
const EXTENSIONLESS_DOC_RE = /^(README|LICENSE)$/i;

/**
 * Whether one path is a documentation file.
 *
 * @param path - Repo-relative path / リポジトリ相対パス
 * @returns True for a documentation file / 文書ファイルなら true
 */
export function isDocFile(path: string): boolean {
  const p = path.replace(/\\/g, '/').trim();
  const base = p.slice(p.lastIndexOf('/') + 1);
  if (base === '') return false;
  if (EXTENSIONLESS_DOC_RE.test(base)) return true;
  const dot = base.lastIndexOf('.');
  const ext = dot > 0 ? base.slice(dot).toLowerCase() : '';
  return DOC_EXTENSIONS.includes(ext);
}

/**
 * Whether every changed file is documentation.
 *
 * @param files - Every changed path / 全変更パス
 * @returns True only for a non-empty list of documentation files; an empty change belongs to the named-test path / 全て文書のときだけ true（空は false）
 */
export function isDocsOnlyChange(files: readonly string[]): boolean {
  return files.length > 0 && files.every(isDocFile);
}
