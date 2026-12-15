/**
 * screen-mock-context
 *
 * Turns the mock a person chose (#1913) into the section the planner, implementer
 * and verifier read, so the choice reaches the built screen (#1914). Returns an
 * empty string when no mock was chosen, which leaves the context byte-identical.
 * Not responsible for asking the person or for judging the finished screen.
 */
import { createLogger } from '../../../config/logger';
import { MOCK_HTML_MAX_BYTES } from './screen-mock-question';
import { readChosenMock, type ChosenMock } from './screen-mock-store';

const log = createLogger('screen-mock-context');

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
    verifier:
      '実装した画面を撮り、この案と並べて verify.md に載せ、配置・要素の有無・文言の違いを列挙すること。画面を撮れなかった場合は完了としないこと。撮れなかったことを verify.md に記録し、人へ知らせること。',
  },
  en: {
    planner:
      'Add "matches the chosen mock" to the plan completion criteria and map each changed screen to this mock.',
    implementer:
      'Follow this mock for layout, elements and wording. If you want to change a point, ask instead of changing it silently.',
    verifier:
      'Screenshot the implemented screen, put it next to this mock in verify.md and list the differences in layout, missing or extra elements, and wording. If the screen could not be captured, do not mark the task complete; record that it was not captured in verify.md and tell the person.',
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
  return `${title}\n\n${lead}${clip}\n\n${fence}html\n${html}\n${fence}\n\n${GUIDE[language][role]}`;
}

/**
 * Read the chosen mock and format it. Never throws.
 *
 * @param taskId - Task / タスク
 * @param role - Which role reads it / 読む役
 * @param language - Output language / 出力言語
 * @returns The section, or '' when no mock was chosen or the read failed / 節。案が無い・読めないときは空文字
 */
export async function buildChosenMockSection(
  taskId: number,
  role: ChosenMockRole,
  language: 'ja' | 'en',
): Promise<string> {
  try {
    const mock = await readChosenMock(taskId);
    return mock ? formatChosenMockSection(mock, role, language) : '';
  } catch (err) {
    // A failed read must not stop the context; the log tells it apart from "no mock".
    log.warn({ err, taskId }, 'could not read the chosen mock');
    return '';
  }
}
