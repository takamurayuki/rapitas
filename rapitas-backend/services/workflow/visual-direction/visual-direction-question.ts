/**
 * visual-direction-question
 *
 * The stored shape of one round of the visual-direction question (task 2061)
 * and the question.md built from it. It reuses the screen-mock format so the
 * chooser screen shows it unchanged. Not responsible for the DB or the model.
 */
import {
  SCREEN_MOCK_CAUSES,
  SCREEN_MOCK_KEYS,
  operatorOption,
  render,
  screenMockQuestionId,
} from '../screen-mock/screen-mock-question';
import { readVisualStyle, type Variant, type VisualStyle } from './visual-direction-style';

export const VISUAL_CAUSES = {
  question: SCREEN_MOCK_CAUSES.visualQuestion,
  chosen: SCREEN_MOCK_CAUSES.visualChosen,
} as const;

/** One of the three directions. */
export interface VisualMock {
  id: string;
  summary: string;
  html: string;
  system: string;
  style: VisualStyle;
}

/** What the question transition's metadata carries. */
export interface VisualMeta {
  round: number;
  state: 'generating' | 'ready' | 'failed';
  questionId: string;
  mocks: VisualMock[];
  rejections: { round: number; reason: string }[];
  failureReason?: string;
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);

/**
 * Read the stored metadata defensively; unreadable directions are dropped.
 *
 * @param raw - Decoded transition metadata / 遷移のメタデータ
 * @returns Typed metadata / 型付きのメタデータ
 */
export function readVisualMeta(raw: Record<string, unknown> | null | undefined): VisualMeta {
  const round = typeof raw?.round === 'number' && raw.round >= 1 ? Math.floor(raw.round) : 1;
  const state =
    raw?.state === 'ready' || raw?.state === 'generating' ? raw.state : ('failed' as const);
  const mocks = (Array.isArray(raw?.mocks) ? raw.mocks : []).flatMap((m, i): VisualMock[] => {
    if (!isObj(m) || typeof m.id !== 'string' || typeof m.html !== 'string') return [];
    const read = readVisualStyle(m.style, (i + 1) as Variant);
    if (!read.ok) return [];
    return [
      {
        id: m.id,
        summary: String(m.summary ?? ''),
        html: m.html,
        system: String(m.system ?? ''),
        style: read.style,
      },
    ];
  });
  const rejections = (Array.isArray(raw?.rejections) ? raw.rejections : []).flatMap((r) =>
    isObj(r) && typeof r.round === 'number' && typeof r.reason === 'string'
      ? [{ round: r.round, reason: r.reason }]
      : [],
  );
  return {
    round,
    state,
    questionId: screenMockQuestionId(round),
    mocks,
    rejections,
    ...(typeof raw?.failureReason === 'string' ? { failureReason: raw.failureReason } : {}),
  };
}

// NOTE: A "|" would break the table and a backtick fence would confuse the chooser's parser.
const cell = (text: string) => text.replace(/\|/g, '/').replace(/`/g, "'");

/**
 * The question that shows the three directions.
 *
 * @param meta - A ready round / 完成した回
 * @param title - Task title / タスクの題名
 * @returns question.md body / 質問の本文
 */
export function buildVisualQuestion(meta: VisualMeta, title: string): string {
  const payload = {
    round: meta.round,
    mocks: meta.mocks.map((m) => ({
      id: m.id,
      summary: cell(m.summary),
      htmlBase64: Buffer.from(m.html, 'utf-8').toString('base64'),
    })),
  };
  const rows = meta.mocks
    .map((m, i) => `| 案${i + 1} | ${m.system} | ${cell(m.summary)} | ${cell(m.style.fitReason)} |`)
    .join('\n');
  const question = {
    id: meta.questionId,
    summary: 'このプロジェクトの見た目の方向を選んでください',
    options: [
      ...meta.mocks.map((m, i) =>
        operatorOption(
          m.id,
          `案${i + 1}: ${cell(m.summary)}`,
          'この案をプロジェクトの見た目の決まりにする',
        ),
      ),
      operatorOption(SCREEN_MOCK_KEYS.none, 'どれも違う', '理由を書いて、3案を作り直す'),
    ],
    freeTextRequired: false,
  };
  return render(
    title,
    `見た目の方向の選択（${meta.round} 回目）`,
    `このプロジェクトで最初の画面を作る前に、見た目の方向を1つ選んでください（画面モックではなく、以後の全画面の決まりです）。\n\n| 案 | 土台 | 特徴 | 合う理由 |\n| --- | --- | --- | --- |\n${rows}`,
    question,
    `\n\`\`\`json:screen-mocks\n${JSON.stringify(payload)}\n\`\`\`\n`,
  );
}

const onlyRegenerate = (
  round: number,
  title: string,
  heading: string,
  body: string,
  summary: string,
) =>
  render(title, heading, body, {
    id: screenMockQuestionId(round),
    summary,
    options: [operatorOption(SCREEN_MOCK_KEYS.regenerate, '作り直す', 'もう一度3案を作る')],
    freeTextRequired: false,
  });

/** The question shown while the directions are being made. */
export const buildVisualGeneratingQuestion = (round: number, title: string): string =>
  onlyRegenerate(
    round,
    title,
    `見た目の方向の案を作成中（${round} 回目）`,
    'しばらくお待ちください。',
    '見た目の方向の案を作っています',
  );

/** The question shown when the directions could not be made. */
export const buildVisualFailureQuestion = (round: number, reason: string, title: string): string =>
  onlyRegenerate(
    round,
    title,
    `見た目の方向の案を作れませんでした（${round} 回目）`,
    `理由: ${reason}\n\n見た目の方向が決まるまで画面は作りません。作り直してください。`,
    '見た目の方向の案を作れませんでした',
  );
