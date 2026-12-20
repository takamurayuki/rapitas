/**
 * screen-mock-question
 *
 * Constants, types and the pure builders for the screen-mock question (#1913):
 * the question.md the person answers and the prompt that asks for one mock.
 * Not responsible for touching the database or calling a model.
 */
import { readSingleFields, type SingleMockFields } from './screen-mock-comments';

/** Transition causes the mock flow records. */
export const SCREEN_MOCK_CAUSES = {
  question: 'screen_mock_question',
  chosen: 'screen_mock_chosen',
  // #1919: the check of the finished screen, asked before the PR is made.
  resultQuestion: 'screen_result_question',
  resultConfirmed: 'screen_result_confirmed',
  resultFix: 'screen_result_fix',
  resultResumed: 'screen_result_resumed',
  resultCaptureMissing: 'screen_result_capture_missing',
  visualQuestion: 'visual_direction_question',
  visualChosen: 'visual_direction_chosen',
} as const;

/**
 * Where the verifier saves the screenshot, relative to the worktree (#1919). `.wf-*` is never
 * committed, so the image does not reach the PR. The server checks only that a non-empty
 * file is there, not what it shows.
 */
export const RESULT_SCREENSHOT_PATH = '.wf-screens/result.png';

/** Whether a pause cause is a mock-style question (choice, result or visual direction). */
export const isMockQuestionCause = (cause: string | null | undefined): boolean =>
  /^(screen_mock|screen_result|visual_direction)_question$/.test(cause ?? '');

/** Mocks shown per round. */
export const MOCK_COUNT = 3;
/** Largest html of one mock, in UTF-8 bytes. */
export const MOCK_HTML_MAX_BYTES = 24576;
/** Longest one-line summary of a mock, in characters. */
export const MOCK_SUMMARY_MAX = 120;
/** Wall-clock cap of one generation call. */
export const MOCK_GENERATION_TIMEOUT_MS = 120_000;

/** Answer keys. `mock-N` picks a mock; the others are fixed. */
export const SCREEN_MOCK_KEYS = {
  none: 'none',
  regenerate: 'regenerate',
  // #1965: the answers of the one-mock check.
  proceed: 'proceed',
  sendComments: 'send-comments',
  backToThree: 'back-to-three',
  mock: (n: number) => `mock-${n}`,
} as const;

/** One mock: a single self-contained html and the one-line aim of it. */
export interface ScreenMock {
  id: string;
  summary: string;
  html: string;
}

/** What the question transition's metadata carries. */
export interface ScreenMockMeta extends SingleMockFields {
  round: number;
  state: 'generating' | 'ready' | 'failed';
  questionId: string;
  mocks: ScreenMock[];
  rejections: { round: number; reason: string }[];
  failureReason?: string;
}

/** The question id of a round. */
export const screenMockQuestionId = (round: number) => `screen-mock-r${round}`;

const isObj = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);

/**
 * Read the stored metadata of a screen-mock question defensively.
 *
 * @param raw - Decoded transition metadata / 遷移のメタデータ
 * @returns The typed metadata; unreadable parts become empty / 型付きのメタデータ
 */
export function readScreenMockMeta(
  raw: Record<string, unknown> | null | undefined,
): ScreenMockMeta {
  const round = typeof raw?.round === 'number' && raw.round >= 1 ? Math.floor(raw.round) : 1;
  const state =
    raw?.state === 'ready' || raw?.state === 'failed' || raw?.state === 'generating'
      ? raw.state
      : 'failed';
  const mocks = (Array.isArray(raw?.mocks) ? raw.mocks : []).flatMap((m): ScreenMock[] =>
    isObj(m) && typeof m.id === 'string' && typeof m.html === 'string'
      ? [{ id: m.id, summary: typeof m.summary === 'string' ? m.summary : '', html: m.html }]
      : [],
  );
  const rejections = (Array.isArray(raw?.rejections) ? raw.rejections : []).flatMap(
    (r): { round: number; reason: string }[] =>
      isObj(r) && typeof r.round === 'number' && typeof r.reason === 'string'
        ? [{ round: r.round, reason: r.reason }]
        : [],
  );
  return {
    round,
    state,
    questionId: typeof raw?.questionId === 'string' ? raw.questionId : screenMockQuestionId(round),
    mocks,
    rejections,
    ...(typeof raw?.failureReason === 'string' ? { failureReason: raw.failureReason } : {}),
    ...readSingleFields(raw),
  };
}

// NOTE: Every option carries requiresOperatorAction. The stale-question heal adopts
// nothing for a question with one marked option, so no timeout can pick a mock.
export const operatorOption = (key: string, label: string, consequence: string) => ({
  key,
  label,
  consequence,
  requiresOperatorAction: true,
});

export function render(title: string, heading: string, body: string, question: object, extra = '') {
  const options = JSON.stringify({ kind: 'execution_continuation', questions: [question] });
  return `# ${heading}\n\n対象タスク: ${title}\n\n${body}\n${extra}\n\`\`\`json:options\n${options}\n\`\`\`\n`;
}

/**
 * The question that shows three mocks.
 *
 * @param meta - A ready round / 完成した回
 * @param title - Task title / タスクの題名
 * @returns question.md body / 質問の本文
 */
export function buildScreenMockQuestion(meta: ScreenMockMeta, title: string): string {
  const payload = {
    round: meta.round,
    mocks: meta.mocks.map((m) => ({
      id: m.id,
      summary: m.summary,
      htmlBase64: Buffer.from(m.html, 'utf-8').toString('base64'),
    })),
  };
  const lines = meta.mocks.map((m, i) => `- 案${i + 1}: ${m.summary}`).join('\n');
  const question = {
    id: meta.questionId,
    summary: '画面のモックを選んでください',
    options: [
      ...meta.mocks.map((m, i) =>
        operatorOption(m.id, `案${i + 1}: ${m.summary}`, 'この案で計画へ進む'),
      ),
      operatorOption(SCREEN_MOCK_KEYS.none, 'どれも違う', '理由を書いて、3案を作り直す'),
    ],
    freeTextRequired: false,
  };
  return render(
    title,
    `画面モックの選択（${meta.round} 回目）`,
    `この変更は画面の見た目か操作を変えます。計画の前に、3案から選んでください。\n\n${lines}`,
    question,
    `\n\`\`\`json:screen-mocks\n${JSON.stringify(payload)}\n\`\`\`\n`,
  );
}

/**
 * The question shown while mocks are being made.
 *
 * @param round - Round number / 回
 * @param title - Task title / タスクの題名
 * @returns question.md body / 質問の本文
 */
export function buildGeneratingQuestion(round: number, title: string): string {
  const question = {
    id: screenMockQuestionId(round),
    summary: 'モックを作っています',
    options: [
      operatorOption(SCREEN_MOCK_KEYS.regenerate, '作り直す', '作成が止まっているときに作り直す'),
    ],
    freeTextRequired: false,
  };
  return render(title, `画面モックを作成中（${round} 回目）`, 'しばらくお待ちください。', question);
}

/**
 * The question shown when mocks could not be made.
 *
 * @param round - Round number / 回
 * @param reason - Failure reason code / 失敗の理由コード
 * @param title - Task title / タスクの題名
 * @returns question.md body / 質問の本文
 */
export function buildFailureQuestion(round: number, reason: string, title: string): string {
  const question = {
    id: screenMockQuestionId(round),
    summary: 'モックを作れませんでした',
    options: [operatorOption(SCREEN_MOCK_KEYS.regenerate, '作り直す', 'もう一度3案を作る')],
    freeTextRequired: false,
  };
  return render(
    title,
    `画面モックを作れませんでした（${round} 回目）`,
    `理由: ${reason}\n\nモックなしでは計画へ進みません。作り直してください。`,
    question,
  );
}

/** Inputs of {@link buildMockPrompt}. */
export interface MockPromptInput {
  title: string;
  description: string;
  criteria: string[];
  /** The task's constraints; a mock must not show a change they forbid. */
  constraints: string[];
  /** The screen as it is today, from formatCurrentScreenSection. */
  currentScreenSection: string;
  researchExcerpt: string;
  /** The design rules; null when the project has none. */
  designDoc: string | null;
  variant: 1 | 2 | 3;
  previous: ScreenMock[];
  rejections: { round: number; reason: string }[];
}

const AIMS: Record<1 | 2 | 3, string> = {
  1: '今の配置を最小限に変える案',
  2: '情報の並べ方を変える案',
  3: '操作の流れを変える案',
};

/**
 * The instruction that asks for one mock.
 *
 * @param input - Task, research, design rules and earlier rounds / 入力
 * @returns The user message / モデルへの指示
 */
export function buildMockPrompt(input: MockPromptInput): string {
  const prev = input.previous.length
    ? `\n## 前の回の案（全部、作り直しで避けること）\n${input.previous
        .map((m) => `### ${m.id}: ${m.summary}\n${m.html}`)
        .join('\n\n')}`
    : '';
  const rej = input.rejections.length
    ? `\n## 却下された理由（全回）\n${input.rejections.map((r) => `- ${r.round} 回目: ${r.reason}`).join('\n')}`
    : '';
  const [ruleLine, ruleSection] =
    input.designDoc === null
      ? [
          '末尾の『見た目の合わせ方』に従う',
          '## 見た目の合わせ方\nこのプロジェクトの既存の画面のスタイル（CSS）に合わせる。渡された情報から読み取れないときは、独自の配色や装飾を作り込まず控えめにする。',
        ]
      : ['次のデザインの決まりに従う', `## デザインの決まり\n${input.designDoc}`];
  return `画面の変更の「モック」を1つ作ってください。この案の狙い: ${AIMS[input.variant]}。

## 守ること
- タスクの制約が禁じている変更（配置・色・部品の追加など）は、どの案にも入れない。案の狙いと制約がぶつかるときは制約を優先し、制約の範囲でできる違いだけを示す。
- 1つの HTML 文書にする。外部の読み込み（link・script・画像の URL・フォント）は使わない。スクリプトは書かない。
- 使える要素は div span section header footer main nav aside article h1-h6 p ul ol li button input label select option textarea table thead tbody tfoot tr th td img strong em small br hr a style と、kbd code pre b i u s mark sub sup abbr time blockquote figure figcaption dl dt dd details summary fieldset legend caption progress だけ。a に href は付けない。
- 上に無い要素は使えない（iframe・svg・form・dialog・video・canvas など）。図やアイコンは文字か CSS の図形で表す。
- 使える属性は class id style title alt type placeholder value disabled checked selected colspan rowspan role lang dir for name tabindex hidden readonly required multiple rows cols min max step maxlength width height scope open と、aria- と data- で始まるものだけ。href と on で始まる属性（onclick など）は使えない。
- meta は charset と viewport だけ。img の src は data:image/png などの base64 だけ。
- 文字参照は &amp; &lt; &gt; &quot; &apos; &nbsp; &times; &copy; &hellip; &middot; &bull; &mdash; &ndash; &larr; &rarr; &uarr; &darr; &check; だけ。数値の文字参照（&#…）は使えない。ほかの記号は文字そのものを書く。
- コメントは <!-- と --> で囲み、中に < > と -- を書かない。
- CSS は style 要素か style 属性に書く。url() と @import、バックスラッシュ（content の \\2715 など）は使わない。
- ${MOCK_HTML_MAX_BYTES} バイト以下。${ruleLine}。
- 出力は、次の形のフェンス1つだけ（JSON は1つ、html は文字列として書く）:
\`\`\`json screen-mock
{"summary":"案の狙いを1行（${MOCK_SUMMARY_MAX}字以内）","html":"<!doctype html>..."}
\`\`\`

## タスク
題名: ${input.title}
説明: ${input.description}
完了条件:
${input.criteria.map((c) => `- ${c}`).join('\n')}
制約:
${input.constraints.map((c) => `- ${c}`).join('\n') || '- （なし）'}

${input.currentScreenSection}

## 調査の抜粋
${input.researchExcerpt}

${ruleSection}
${prev}${rej}`;
}

/**
 * Load the module that answers a screen-mock pause.
 *
 * @param cause - The pause's cause / 停止の cause
 * @returns The answer module of the mock-choice or the result question, or null for any other cause / 回答のモジュール
 */
export async function loadMockAnswerModule(cause: string | null | undefined) {
  if (cause === SCREEN_MOCK_CAUSES.question) return import('./screen-mock-answer');
  if (cause === SCREEN_MOCK_CAUSES.resultQuestion) return import('./screen-mock-result-answer');
  if (cause === SCREEN_MOCK_CAUSES.visualQuestion)
    return import('../visual-direction/visual-direction-answer');
  return null;
}
