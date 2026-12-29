/**
 * screen-mock-context
 *
 * Turns the mock a person chose (#1913) into the section the planner, implementer
 * and verifier read, so the choice reaches the built screen (#1914). Without a mock, a verifier
 * is told to capture the screen when the diff changes one or cannot be read (#2073). The reason a
 * person gave with 「直してほしい」 reaches the implementer and the verifier, and overrides the plan and
 * the mock for the verifier (#2352). Returns an empty string when there is nothing to say, which
 * leaves the context byte-identical; a choice or reason that cannot be read throws.
 * Not responsible for asking the person or for judging the finished screen.
 */
import { MOCK_HTML_MAX_BYTES, RESULT_SCREENSHOT_PATH } from './screen-mock-question';
import { formatCommentsForPrompt } from './screen-mock-comments';
import { buildUxChecklistSection } from './ux-checklist';
import {
  FLUTTER_GUIDE,
  isFlutterOnlyDiff,
  needsFlutterCaptureGuide,
} from './flutter-capture-guide';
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
    verifier: `実装した画面を撮り、この案と並べて verify.md に載せ、配置・要素の有無・文言の違いを列挙すること。画面を撮れなかった場合は完了としないこと。画面は ${RESULT_SCREENSHOT_PATH}（worktree 直下）へ、中身も PNG で 5MB 以内の通常のファイルとして保存すること（JPEG の拡張子だけを変えたものは表示できず、完了が止まる）。人が使っているブラウザやデスクトップは撮らず、ヘッドレスのブラウザでページの中だけを撮ること。撮れなかったことを verify.md に記録し、人へ知らせること。`,
  },
  en: {
    planner:
      'Add "matches the chosen mock" to the plan completion criteria and map each changed screen to this mock.',
    implementer:
      'Follow this mock for layout, elements and wording. If you want to change a point, ask instead of changing it silently.',
    verifier: `Screenshot the implemented screen, put it next to this mock in verify.md and list the differences in layout, missing or extra elements, and wording. Save the screenshot to ${RESULT_SCREENSHOT_PATH} in the worktree as a real PNG, a regular file of at most 5MB (a JPEG renamed to .png cannot be shown and holds the task). Never capture the operator's own browser or desktop: use a headless browser and capture the page only. If the screen could not be captured, do not mark the task complete; record that it was not captured in verify.md and tell the person.`,
  },
} as const;

/** What a verifier without a chosen mock is told when the diff changes a screen (#2073). */
const CAPTURE = {
  ja: `# 画面の撮影（出来上がりの確認に使う）\n\nこのタスクは画面を変えています（差分を読めず、否定できない場合を含む）。変更した画面を撮り、${RESULT_SCREENSHOT_PATH}（worktree 直下）に置くこと。暗い表示があれば .wf-screens/result-dark.png にも置くこと。画像は PNG、5MB 以内、通常のファイル（リンク不可）にすること。人が使っているブラウザやデスクトップは撮らず、ヘッドレスのブラウザでページの中だけを撮ること。どの画面（URL のパス）を撮ったかを verify.md に書くこと。条件を満たす画像が置かれるまで PR は作られない。撮れなかった場合は、理由を verify.md に書くこと。`,
  en: `# Screen capture (used for the result check)\n\nThis task changes a screen (or the diff could not be read, so that cannot be ruled out). Capture the changed screen and save it to ${RESULT_SCREENSHOT_PATH} in the worktree. If there is a dark view, also save it to .wf-screens/result-dark.png. The image must be a PNG of at most 5MB and a regular file (no link). Never capture the operator's own browser or desktop: use a headless browser and capture the page only. Write which screen (URL path) you captured in verify.md. No PR is made until such an image is there. If you could not capture it, write why in verify.md.`,
} as const;

const FIX = {
  ja: {
    implementer: '# 前回の出来上がりへの指摘（直すこと）',
    verifier:
      '# 人が出した出来上がりの直しの指示（計画とモックより優先）\n\nこの回の判定では、次の理由を計画（plan.md）と選んだ画面の案より優先すること。理由とぶつかる計画や案の記述（「案のとおりであること」の完了条件のうち、ぶつかる部分を含む）に合わせていないことは、欠陥や未達としない。違いの一覧には「人の直しの指示による変更」と書く。理由とぶつからない部分（試験の不足、壊れた振る舞い、案のその他の配置・要素・文言など）は今までどおり判定すること。',
  },
  en: {
    implementer: '# Fix requested on the last result',
    verifier:
      '# Fix requested by the person on the result (overrides the plan and the mock)\n\nFor this judgment the reason below overrides the plan (plan.md) and the chosen mock. Not matching a plan or mock statement that conflicts with the reason (including the conflicting part of a "matches the chosen mock" criterion) is not a defect or an unmet item; list it as "changed at the person\'s request". Judge everything that does not conflict with the reason as before (missing tests, broken behavior, other layout, elements and wording of the mock).',
  },
} as const;

/** The unanswered 「直してほしい」 reason under the role's heading, or ''. */
async function buildFixSection(
  taskId: number,
  role: 'implementer' | 'verifier',
  language: 'ja' | 'en',
): Promise<string> {
  const reason = await readLatestFixReason(taskId);
  return reason ? `${FIX[language][role]}\n\n${reason}` : '';
}

/**
 * Format the section for one role.
 *
 * @param mock - The chosen mock / 選ばれた案
 * @param role - Which role reads it / 読む役
 * @param language - Output language / 出力言語
 * @param flutterOnly - The diff's screen files are all Flutter (#2346) / 画面の差分が Flutter だけ
 * @returns The section text / 節の本文
 */
export function formatChosenMockSection(
  mock: ChosenMock,
  role: ChosenMockRole,
  language: 'ja' | 'en',
  flutterOnly = false,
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
  const guide =
    flutterOnly && role === 'verifier'
      ? `${FLUTTER_GUIDE.compare[language]}\n\n${FLUTTER_GUIDE.verifier[language]}`
      : GUIDE[language][role];
  return `${title}\n\n${lead}${clip}\n\n${fence}html\n${html}\n${fence}\n\n${notes}${guide}`;
}

/**
 * Read the chosen mock and format it.
 *
 * @param taskId - Task / タスク
 * @param role - Which role reads it / 読む役
 * @param language - Output language / 出力言語
 * @returns The chosen mock and the fix reason (implementer and verifier), the capture instruction
 *   for a verifier of a screen diff without a mock, or ''; a verifier of a mock or a screen diff also
 *   gets the UX checklist, before the fix reason / 案と直しの指摘（実装役と検証役）。案の無い画面変更の
 *   検証役には撮影の指示。案か画面差分のある検証役には点検項目が直しの指摘の前に付く。該当が無ければ空文字
 * @throws When a chosen mock or the fix reason cannot be read, so the role does not start without it /
 *   選ばれた案か直しの理由を読めないとき（それなしで役を始めない）
 */
export async function buildChosenMockSection(
  taskId: number,
  role: ChosenMockRole,
  language: 'ja' | 'en',
): Promise<string> {
  const mock = await readChosenMock(taskId);
  if (!mock && role === 'verifier') {
    // Loaded on demand: only this case needs git.
    const { checkScreenDiff } = await import('./screen-diff-check');
    // NOTE: A result check needs no mock (#2056), so both mock-less exits still carry its reason.
    const fix = await buildFixSection(taskId, role, language);
    if ((await checkScreenDiff(taskId)).kind === 'none') return fix;
    const capture = (await isFlutterOnlyDiff(taskId))
      ? FLUTTER_GUIDE.verifier[language]
      : CAPTURE[language];
    return [capture, await buildUxChecklistSection(language), fix].filter(Boolean).join('\n\n');
  }
  const flutterOnly = role === 'verifier' && (await isFlutterOnlyDiff(taskId));
  const section = mock ? formatChosenMockSection(mock, role, language, flutterOnly) : '';
  if (role === 'verifier') {
    // Last on purpose: the override is read after the plan's mock and checklist.
    const checklist = await buildUxChecklistSection(language);
    const fix = await buildFixSection(taskId, role, language);
    return [section, checklist, fix].filter(Boolean).join('\n\n');
  }
  if (role !== 'implementer') return section;
  const flutter = (await needsFlutterCaptureGuide(taskId))
    ? FLUTTER_GUIDE.implementer[language]
    : '';
  const guided = [section, flutter].filter(Boolean).join('\n\n');
  // #1919: the person's reason for 「直してほしい」 reaches the implementer through the one
  // section it always reads, not through the answer text it has no reason to open.
  // NOTE: A result check without a mock (#2056) still sends its reason here.
  const fix = await buildFixSection(taskId, role, language);
  return [guided, fix].filter(Boolean).join('\n\n');
}
