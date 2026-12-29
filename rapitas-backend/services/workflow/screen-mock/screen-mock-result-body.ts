/**
 * screen-mock-result-body
 *
 * The text and options of the result question (#1919), with a chosen mock or without one
 * (#2056). Pure. Not responsible for deciding when to ask (screen-mock-result-question.ts).
 */
import { buildResultViewBlock, type ResultViewInput } from './screen-mock-result-view';
import type { ScreenDiff } from './screen-diff-check';

/** Answer keys of the result question. */
export const RESULT_KEYS = { ok: 'ok', fix: 'fix' } as const;

/** The question id of a round. */
export const resultQuestionId = (round: number) => `screen-result-r${round}`;

/** Screen files named in a question without a mock. */
const LISTED_FILES = 20;

// NOTE: Each option carries requiresOperatorAction so no timeout can adopt an answer.
const option = (key: string, label: string, consequence: string) => ({
  key,
  label,
  consequence,
  requiresOperatorAction: true,
});

/** What the person is asked to check when no mock was chosen. */
function noMockText(diff: ScreenDiff | undefined): string {
  const ask =
    'モックは選んでいません。付けた画像で、実装した画面の見た目を確かめてください。どの画面を撮ったかは verify.md を見てください。';
  if (diff?.kind !== 'screen') {
    return `差分を読めなかったため、画面が変わったかを判定できません。${ask}`;
  }
  const list = diff.files
    .slice(0, LISTED_FILES)
    .map((file) => `- \`${file.replace(/[`\r\n]/g, ' ')}\``)
    .join('\n');
  return `差分に画面のファイルがあります（${diff.files.length} 件）。\n\n${list}\n\n${ask}`;
}

/** What the Flutter capture (#2346) adds to the text. */
export interface ResultNotes {
  /** Why no screenshot could be taken; the diff is shown instead. */
  captureFailure?: string;
  /** Web and mobile screens both changed, and only the web one was captured. */
  mobileNotCaptured?: boolean;
}

function captureFailureText(reason: string, summary: string | null): string {
  const target =
    summary === null
      ? 'モックは選んでいません。下の差分を確かめてください。'
      : `選んだ案（${summary}）と、下の差分を確かめてください。`;
  return `画面の画像を撮れなかったので、代わりにコードの差分を見せます。撮れなかった理由: ${reason}。${target}`;
}

/**
 * Build the question.md of one round.
 *
 * @param round - Round, 1 for the first ask / 回
 * @param title - Task title / タスクの題名
 * @param summary - One line of the chosen mock, or null when none was chosen / 選ばれた案の一行。案が無ければ null
 * @param view - Mock HTML and image facts for the screen; omitted = no `json:screen-result` block / 画面用の情報
 * @param diff - The screen files found, for a task with no mock / 案が無いときの差分の判定
 * @param notes - Why there is no image, or which screen was not captured / 画像が無い理由や未撮影の注記
 * @returns question.md body / 質問の本文
 */
export function buildResultQuestion(
  round: number,
  title: string,
  summary: string | null,
  view?: ResultViewInput,
  diff?: ScreenDiff,
  notes?: ResultNotes,
): string {
  const question = {
    id: resultQuestionId(round),
    summary: '出来上がりの画面を確かめてください',
    options: [
      option(RESULT_KEYS.ok, 'このとおりでよい', 'コミットと PR へ進む'),
      option(RESULT_KEYS.fix, '直してほしい', '理由を実装役へ返し、直したあともう一度確かめる'),
    ],
    freeTextRequired: false,
  };
  const options = JSON.stringify({ kind: 'execution_continuation', questions: [question] });
  let what: string;
  if (notes?.captureFailure !== undefined) what = captureFailureText(notes.captureFailure, summary);
  else if (summary === null) what = noMockText(diff);
  else if (view?.codeDiff)
    what = `このタスクは画面のファイルを変えていないので、画面の画像の代わりにコードの差分を見せます。選んだ案（${summary}）と、下の差分を確かめてください。`;
  else
    what = `選んだ案（${summary}）と、出来上がった画面（verify.md に並べてあります）を見比べてください。`;
  if (notes?.mobileNotCaptured) what += 'モバイルの画面は撮っていません。';
  return (
    `# 出来上がりの確認（${round} 回目）\n\n対象タスク: ${title}\n\n` +
    `${what}「直してほしい」のときは、直す点を理由に書いてください。\n\n` +
    `\`\`\`json:options\n${options}\n\`\`\`\n` +
    (view ? buildResultViewBlock(view) : '')
  );
}
