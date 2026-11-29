/**
 * shell-safe-path
 *
 * Decides which test file paths may be written into a shell command, and quotes
 * only those. Not responsible for escaping: commands run with `shell: true`
 * under cmd.exe or sh, and no quoting is right for both, so anything outside
 * the allowed characters is refused.
 */

// NOTE: `[` `]` `(` `)` are allowed for Next.js route folders; inside double
// quotes neither cmd.exe nor sh gives them a meaning.
const SHELL_SAFE_PATH_RE = /^[A-Za-z0-9 ._\-/@+[\]()]+$/;

/**
 * @param file - Relative file path / 相対パス
 * @returns True when the path may be double-quoted into a command / 安全なら true
 */
export function isShellSafePath(file: string): boolean {
  return SHELL_SAFE_PATH_RE.test(file);
}

/**
 * The only way test commands quote file paths.
 *
 * @param files - Test files / テストファイル
 * @returns Double-quoted paths separated by spaces / 引用して空白で連結した文字列
 * @throws {Error} When any path is not shell safe / 安全でないパスがある場合
 */
export function quoteTestPaths(files: string[]): string {
  const unsafe = files.filter((file) => !isShellSafePath(file));
  if (unsafe.length > 0) {
    throw new Error(
      `シェルで安全に渡せないパス: ${unsafe.map((file) => JSON.stringify(file)).join(', ')}`,
    );
  }
  return files.map((file) => `"${file}"`).join(' ');
}
