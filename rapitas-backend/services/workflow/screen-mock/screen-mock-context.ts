/**
 * screen-mock-context
 *
 * Turns the mock a person chose (#1913) into the section the planner, implementer
 * and verifier read, so the choice reaches the built screen (#1914). Returns an
 * empty string only when no mock was chosen and no fix was asked, which leaves the context
 * byte-identical; a choice that cannot be read throws.
 * Not responsible for asking the person or for judging the finished screen.
 */
import { MOCK_HTML_MAX_BYTES, RESULT_SCREENSHOT_PATH } from './screen-mock-question';
import { formatCommentsForPrompt } from './screen-mock-comments';
import { readChosenMock, readLatestFixReason, type ChosenMock } from './screen-mock-store';

/** Roles that read the chosen mock. */
export type ChosenMockRole = 'planner' | 'implementer' | 'verifier';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function clampHtml(html: string): { html: string; clipped: boolean } {
  const bytes = encoder.encode(html);
  if (bytes.length <= MOCK_HTML_MAX_BYTES) return { html, clipped: false };
  // NOTE: a cut inside a multi-byte character becomes U+FFFD, which is harmless in a prompt.
  return { html: decoder.decode(bytes.slice(0, MOCK_HTML_MAX_BYTES)), clipped: true };
}

/** A fence longer than any backtick run in the HTML, so the HTML cannot close it. */
function fenceFor(html: string): string {
  const longest = Math.max(0, ...(html.match(/`+/g) ?? []).map((run) => run.length));
  return '`'.repeat(Math.max(3, longest + 1));
}

const GUIDE = {
  ja: {
    planner:
      '計画の完了条件に「選ばれた案のとおりであること」を加え、変更予定の画面をこの案に対応づけること。',
    implementer:
      '実装はこの案の配置・要素・文言に従うこと。変えたい点があれば、黙って変えずに質問すること。',
    verifier: `実装した画面を撮り、この案と並べて verify.md に載せ、配置・要素の有無・文言の違いを列挙すること。画面を撮れなかった場合は完了としないこと。画面は ${RESULT_SCREENSHOT_PATH}（worktree 直下）へ保存すること（サーバーはこのファイルの有無と大きさを見る）。撮れなかったことを verify.md に記録し、人へ知らせること。`,
  },
  en: {
    planner:
      'Add "matches the chosen mock" to the plan completion criteria and map each changed screen to this mock.',
    implementer:
      'Follow this mock for layout, elements and wording. If you want to change a point, ask instead of changing it silently.',
    verifier: `Screenshot the implemented screen, put it next to this mock in verify.md and list the differences in layout, missing or extra elements, and wording. Save the screenshot to ${RESULT_SCREENSHOT_PATH} in the worktree (the server checks that this file exists and is not empty). If the screen could not be captured, do not mark the task complete; record that it was not captured in verify.md and tell the person.`,
  },
} as const;

/**
 * Format the section for one role.
 *
 * @param mock - The chosen mock / 選ばれた案
 * @param role - Which role reads it / 読む役
 * @param language - Output language / 出力言語
 * @returns The section text / 節の本文
 */
export function formatChosenMockSection(
  mock: ChosenMock,
  role: ChosenMockRole,
  language: 'ja' | 'en',
): string {
  const { html, clipped } = clampHtml(mock.html);
  const fence = fenceFor(html);
  const ja = language === 'ja';
  const title = ja ? '# 人が選んだ画面の案' : '# Chosen mock (picked by the person)';
  const lead = ja
    ? `案 ${mock.mockId}（第${mock.round}回）の狙い: ${mock.summary}`
    : `Mock ${mock.mockId} (round ${mock.round}) — intent: ${mock.summary}`;
  const clip = clipped
    ? ja
      ? `\n注意: HTML は ${MOCK_HTML_MAX_BYTES} バイトで切り詰めてある。`
      : `\nNote: the HTML was cut at ${MOCK_HTML_MAX_BYTES} bytes.`
    : '';
  // #1965: the comments left while this mock was re-drawn, with the place each one pointed at.
  const notes = mock.comments?.length
    ? `${ja ? '## この案へのコメントの全部（位置は、その回の案に対する割合）' : '## All comments left on this mock (places are relative to the mock of that round)'}\n\n${formatCommentsForPrompt(mock.comments ?? [])}\n\n`
    : '';
  return `${title}\n\n${lead}${clip}\n\n${fence}html\n${html}\n${fence}\n\n${notes}${GUIDE[language][role]}`;
}

/**
 * Read the chosen mock and format it.
 *
 * @param taskId - Task / タスク
 * @param role - Which role reads it / 読む役
 * @param language - Output language / 出力言語
 * @returns The section, or '' when no mock was chosen and no fix is pending / 節。案も直しの指摘も無ければ空文字
 * @throws When a chosen mock cannot be read, so the role does not start without it / 選ばれた案を読めないとき（案なしで役を始めない）
 */
export async function buildChosenMockSection(
  taskId: number,
  role: ChosenMockRole,
  language: 'ja' | 'en',
): Promise<string> {
  const mock = await readChosenMock(taskId);
  const section = mock ? formatChosenMockSection(mock, role, language) : '';
  if (role !== 'implementer') return section;
  // #1919: the person's reason for 「直してほしい」 reaches the implementer through the one
  // section it always reads, not through the answer text it has no reason to open.
  const reason = await readLatestFixReason(taskId);
  // NOTE: A result check without a mock (#2056) still sends its reason here.
  if (!reason) return section;
  const head =
    language === 'ja'
      ? '# 前回の出来上がりへの指摘（直すこと）'
      : '# Fix requested on the last result';
  return [section, head, reason].filter(Boolean).join('\n\n');
}
