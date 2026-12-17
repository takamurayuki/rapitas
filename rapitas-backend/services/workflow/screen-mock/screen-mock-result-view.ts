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
  /** The chosen mock's HTML / 選んだ案の HTML */
  html: string;
  /** Whether a dark-mode image was taken / 暗い表示の画像があるか */
  hasDark: boolean;
}

/**
 * Whether a non-empty dark-mode image is there. Any failure means "no dark image": the dark view
 * is optional, so it is simply not offered.
 *
 * @param worktree - Worktree root, or null / worktree のルート
 * @returns True when the file has at least one byte / 1バイト以上なら true
 */
export async function hasDarkResultImage(worktree: string | null): Promise<boolean> {
  const file = worktree ? resultImageFile(worktree, 'result-dark') : null;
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
    htmlBase64: Buffer.from(input.html, 'utf-8').toString('base64'),
    imageUrl: `${base}/result${query}`,
    darkImageUrl: input.hasDark ? `${base}/result-dark${query}` : null,
  };
  return `\n\`\`\`json:screen-result\n${JSON.stringify(payload)}\n\`\`\`\n`;
}
