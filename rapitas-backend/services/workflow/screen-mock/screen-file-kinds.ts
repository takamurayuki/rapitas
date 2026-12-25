/**
 * screen-file-kinds
 *
 * Tells from a path alone whether a file draws a screen (#2056), for any project.
 * Not responsible for reading file contents or for deciding whether a change is visible.
 */

/** Extensions of files that draw a screen. */
export const SCREEN_FILE_EXTENSIONS: readonly string[] = [
  '.tsx',
  '.jsx',
  '.vue',
  '.svelte',
  '.css',
  '.scss',
  '.sass',
  '.less',
  '.html',
];

/** A base name ending in `-test-helper(s)` or `-test-util(s)` before the extension. */
const TEST_HELPER_NAME = /-test-(helpers?|utils?)\.[a-z]+$/;

/**
 * Whether the path is a screen file. Tests and the workflow's own directories are not.
 *
 * @param file - Path, with either separator / パス（区切りはどちらでもよい）
 * @returns True for a non-test file with a screen extension / テスト以外の画面ファイルなら true
 */
export function isScreenFile(file: string): boolean {
  const segments = file.replace(/\\/g, '/').split('/');
  const name = (segments[segments.length - 1] ?? '').toLowerCase();
  if (!SCREEN_FILE_EXTENSIONS.some((ext) => name.endsWith(ext))) return false;
  if (name.includes('.test.') || name.includes('.spec.')) return false;
  // NOTE: Test-only helpers kept beside their tests (`*-test-helpers.tsx`) draw nothing users
  // see; counting them raised a mock for a test-only change (task 2307).
  if (TEST_HELPER_NAME.test(name)) return false;
  // `.wf-*` holds the flow's own screenshots and transport files, `.worktrees` other tasks.
  return !segments.some((s) => s === '__tests__' || s === '.worktrees' || s.startsWith('.wf-'));
}

/**
 * The screen files among the paths.
 *
 * @param files - Paths / パス一覧
 * @returns Those that draw a screen, in order / 画面ファイルだけ
 */
export function screenFilesOf(files: readonly string[]): string[] {
  return files.filter(isScreenFile);
}
