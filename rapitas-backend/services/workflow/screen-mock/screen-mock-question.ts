/**
 * screen-mock-question
 *
 * Constants, types and the pure builders for the screen-mock question (#1913):
 * the question.md the person answers and the prompt that asks for one mock.
 * Not responsible for touching the database or calling a model.
 */
import { readSingleFields, type SingleMockFields } from './screen-mock-comments';
import {
  MOCK_FIT_MAX,
  oneSentence,
  readUsageContext,
  usageLines,
  type UsageContext,
} from './screen-mock-usage-context';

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
  // #2299: no check was asked because the task only removes screens.
  resultSkippedDeletion: 'screen_result_skipped_deletion',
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
// NOTE: The prompt and its limits moved to screen-mock-prompt.ts (#2284) for the line budget;
// re-exported so callers keep this import path.
export {
  MOCK_HTML_MAX_BYTES,
  MOCK_SUMMARY_MAX,
  buildMockPrompt,
  type MockPromptInput,
} from './screen-mock-prompt';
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
  /** How the mock fits the usage context (#2285). */
  fit?: string;
}

/** What the question transition's metadata carries. */
export interface ScreenMockMeta extends SingleMockFields {
  round: number;
  state: 'generating' | 'ready' | 'failed';
  questionId: string;
  mocks: ScreenMock[];
  rejections: { round: number; reason: string }[];
  failureReason?: string;
  /** What the round's mocks were drawn against (#2285). */
  usageContext?: UsageContext;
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
  const mocks = (Array.isArray(raw?.mocks) ? raw.mocks : []).flatMap((m): ScreenMock[] => {
    if (!isObj(m) || typeof m.id !== 'string' || typeof m.html !== 'string') return [];
    const summary = typeof m.summary === 'string' ? m.summary : '';
    const fit = oneSentence(m.fit, MOCK_FIT_MAX);
    return [{ id: m.id, summary, html: m.html, ...(fit ? { fit } : {}) }];
  });
  const usageContext = readUsageContext(raw?.usageContext);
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
    ...(usageContext ? { usageContext } : {}),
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

/** The section that leads a mock question, empty without a usage context (#2285). */
export const usageSection = (context: UsageContext | undefined): string =>
  context ? `#### 利用状況\n\n${usageLines(context)}\n\n` : '';

/** One line per mock; how it fits sits under it only when the round has a usage context. */
export const mockLines = (meta: ScreenMockMeta): string =>
  meta.mocks
    .map((m, i) => {
      const fit = meta.usageContext && m.fit ? `\n  - 利用状況への合い方: ${m.fit}` : '';
      return `- 案${i + 1}: ${m.summary}${fit}`;
    })
    .join('\n');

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
    `${usageSection(meta.usageContext)}この変更は画面の見た目か操作を変えます。計画の前に、3案から選んでください。\n\n${mockLines(meta)}`,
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
