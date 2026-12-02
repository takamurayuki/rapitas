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

/** Documentation formats. */
export const DOC_EXTENSIONS: readonly string[] = ['.md', '.mdx', '.rst', '.adoc', '.txt'];

/**
 * `.txt` files that are dependency lists or build definitions (lower-cased path).
 * Checked before the format table, so they are never documentation.
 */
const NON_DOC_TXT_RES: readonly RegExp[] = [
  /(^|\/)(requirements|constraints)[^/]*\.txt$/,
  /(^|\/)(requirements|constraints)\/.*\.txt$/,
  /(^|\/)cmakelists\.txt$/,
];

/**
 * README / LICENSE without a format extension, with a known name or language
 * suffix. Suffixes are listed so a code extension (`README.py`) never matches.
 */
const EXTENSIONLESS_DOC_RE =
  /^(readme|license)([-_](mit|apache|bsd))?([-_.](ja|en|zh|ko|fr|de)([-_][a-z]{2})?)?$/i;

/**
 * Whether one path is a documentation file.
 *
 * @param path - Repo-relative path / リポジトリ相対パス
 * @returns True for a documentation file / 文書ファイルなら true
 */
export function isDocFile(path: string): boolean {
  const p = path.replace(/\\/g, '/').trim();
  if (NON_DOC_TXT_RES.some((re) => re.test(p.toLowerCase()))) return false;
  const base = p.slice(p.lastIndexOf('/') + 1);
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
