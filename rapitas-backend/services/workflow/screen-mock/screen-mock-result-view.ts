/**
 * screen-mock-result-view
 *
 * Builds the `json:screen-result` block of the result question (#1977): what the screen needs to
 * show the chosen mock beside the finished screen. Not responsible for the question text
 * (screen-mock-result-question.ts) or for serving the image (screen-mock-result-image.ts).
 */
import { lstat } from 'node:fs/promises';
import { MAX_RESULT_IMAGE_BYTES, resultImageFile } from './screen-mock-result-image';

/** What the view block is built from. */
export interface ResultViewInput {
  taskId: number;
  round: number;
  /** The chosen mock's HTML, or null when no mock was chosen / 選んだ案の HTML。案が無ければ null */
  html: string | null;
  /** False when there is no servable light image (only without a mock) / 配信できる画像が無ければ false */
  hasImage?: boolean;
  /** Whether a dark-mode image was taken / 暗い表示の画像があるか */
  hasDark: boolean;
}

/**
 * Whether the image window would serve this screenshot. Any failure means no.
 *
 * @param worktree - Worktree root, or null / worktree のルート
 * @param name - `result` or `result-dark` / 名前
 * @returns True for a regular file of 1 byte to 5MB / 1バイトから5MBの通常ファイルなら true
 */
export async function isServableResultImage(
  worktree: string | null,
  name: 'result' | 'result-dark',
): Promise<boolean> {
  const file = worktree ? resultImageFile(worktree, name) : null;
  if (!file) return false;
  try {
    // Same test the window applies (no link, 1 byte to 5MB), so an offered image is one it serves.
    const info = await lstat(file);
    return info.isFile() && info.size > 0 && info.size <= MAX_RESULT_IMAGE_BYTES;
  } catch {
    return false;
  }
}

/**
 * Whether a servable dark-mode image is there. The dark view is optional.
 *
 * @param worktree - Worktree root, or null / worktree のルート
 * @returns True when the file can be served / 配信できれば true
 */
export function hasDarkResultImage(worktree: string | null): Promise<boolean> {
  return isServableResultImage(worktree, 'result-dark');
}

/**
 * The fenced block appended to the question body.
 *
 * @param input - Task, round, mock HTML and whether a dark image exists / 入力
 * @returns A `json:screen-result` fence / フェンス付きのブロック
 */
export function buildResultViewBlock(input: ResultViewInput): string {
  const base = `/workflow/tasks/${input.taskId}/screen-result`;
  // NOTE: ?round makes the URL differ per round, so a cached image of an earlier round is not reused.
  const query = `?round=${input.round}`;
  const payload = {
    round: input.round,
    htmlBase64: input.html === null ? null : Buffer.from(input.html, 'utf-8').toString('base64'),
    imageUrl: input.hasImage === false ? null : `${base}/result${query}`,
    darkImageUrl: input.hasDark ? `${base}/result-dark${query}` : null,
  };
  return `\n\`\`\`json:screen-result\n${JSON.stringify(payload)}\n\`\`\`\n`;
}
