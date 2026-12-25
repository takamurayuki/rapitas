/**
 * screen-mock-result-view
 *
 * Builds the `json:screen-result` block of the result question (#1977): what the screen needs to
 * show the chosen mock beside the finished screen. Not responsible for the question text
 * (screen-mock-result-question.ts) or for serving the image (screen-mock-result-image.ts).
 */
// NOTE: No size or type check of its own (lstat was removed): a second copy of the window's rules
// offered files the window refused, such as a non-PNG (#2056).
import { fsResultImageIo, readResultImage } from './screen-mock-result-image';

/** What the view block is built from. */
export interface ResultViewInput {
  taskId: number;
  round: number;
  /** The chosen mock's HTML, or null when no mock was chosen / 選んだ案の HTML。案が無ければ null */
  html: string | null;
  /** Whether a dark-mode image was taken / 暗い表示の画像があるか */
  hasDark: boolean;
  /** Show the code diff instead of the image (#2311) / 画像の代わりに差分を見せる */
  codeDiff?: boolean;
}

/**
 * Whether the image window would serve this screenshot: the window's own read decides.
 *
 * @param worktree - Worktree root, or null / worktree のルート
 * @param name - `result` or `result-dark` / 名前
 * @returns True only when the window would answer with the image / 配信できる場合だけ true
 */
export async function isServableResultImage(
  worktree: string | null,
  name: 'result' | 'result-dark',
): Promise<boolean> {
  if (!worktree) return false;
  // NOTE: The task id only reaches worktreeOf, which is replaced here.
  const io = { ...fsResultImageIo, worktreeOf: async () => worktree };
  return (await readResultImage(0, name, io)).kind === 'ok';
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
    imageUrl: input.codeDiff ? null : `${base}/result${query}`,
    darkImageUrl: input.hasDark ? `${base}/result-dark${query}` : null,
    ...(input.codeDiff ? { diffUrl: `${base}-diff${query}` } : {}),
  };
  return `\n\`\`\`json:screen-result\n${JSON.stringify(payload)}\n\`\`\`\n`;
}
