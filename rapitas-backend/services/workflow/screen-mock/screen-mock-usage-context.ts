/**
 * screen-mock-usage-context
 *
 * The usage context a mock round is drawn against (#2285): who uses the screen, in which
 * situation and what they must be able to do. Asks a model for the three sentences in a
 * fixed shape and renders the question's section. Not responsible for calling the model
 * transport (the caller passes it) or for storing the result.
 */
import { createLogger } from '../../../config/logger';

const log = createLogger('screen-mock-usage-context');

/** Longest sentence of the usage context, in characters. */
export const USAGE_SENTENCE_MAX = 200;
/** Longest sentence saying how one mock fits the context, in characters. */
export const MOCK_FIT_MAX = 120;

/** Who uses the screen, when, and what they must be able to do. */
export interface UsageContext {
  who: string;
  situation: string;
  goal: string;
}

/** Inputs of the usage-context instruction. */
export interface UsagePromptInput {
  title: string;
  description: string;
  criteria: string[];
  constraints: string[];
  researchExcerpt: string;
  rejections: { round: number; reason: string }[];
}

/**
 * Reduce a model's sentence to one line that cannot open or close a fence.
 *
 * @param value - What the model sent / モデルの値
 * @param max - Longest accepted length / 上限の文字数
 * @returns The sentence, or null when empty, too long or not a string / 使えない値は null
 */
export function oneSentence(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  const text = value.replace(/`/g, '').replace(/\s+/g, ' ').trim();
  return text && text.length <= max ? text : null;
}

/**
 * Read a usage context from a stored row or a model's object.
 *
 * @param raw - Decoded value / 復号した値
 * @returns The context, or null unless all three sentences are usable / 3文そろわなければ null
 */
export function readUsageContext(raw: unknown): UsageContext | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  const who = oneSentence(o.who, USAGE_SENTENCE_MAX);
  const situation = oneSentence(o.situation, USAGE_SENTENCE_MAX);
  const goal = oneSentence(o.goal, USAGE_SENTENCE_MAX);
  return who && situation && goal ? { who, situation, goal } : null;
}

/** The three labelled lines, shared by the question and the mock instruction. */
export function usageLines(context: UsageContext): string {
  return [
    `- 誰が: ${context.who}`,
    `- どの場面で: ${context.situation}`,
    `- 何ができれば良いか: ${context.goal}`,
  ].join('\n');
}

/**
 * The instruction that asks for the three sentences.
 *
 * @param input - Task, research and earlier rejections / タスク・調査・却下理由
 * @returns The user message / モデルへの指示
 */
export function buildUsageContextPrompt(input: UsagePromptInput): string {
  const rejections = input.rejections.length
    ? `\n\n## 前の回の案が却下された理由（利用状況の誤りがあれば直す）\n${input.rejections
        .map((r) => `- ${r.round} 回目: ${r.reason}`)
        .join('\n')}`
    : '';
  return `画面の変更のモックを作る前に、「利用状況」を決めてください。誰が、どの場面で、何ができれば良いかを、それぞれ1文（${USAGE_SENTENCE_MAX}字以内）で書きます。
下の情報にある事実から考え、無い機能は足さないこと。
出力は、次の形のフェンス1つだけ:
\`\`\`json usage-context
{"who":"誰が","situation":"どの場面で","goal":"何ができれば良いか"}
\`\`\`

## タスク
題名: ${input.title}
説明: ${input.description}
完了条件:
${input.criteria.map((c) => `- ${c}`).join('\n')}
制約:
${input.constraints.map((c) => `- ${c}`).join('\n') || '- （なし）'}

## 調査の抜粋
${input.researchExcerpt}${rejections}`;
}

const FENCE = /```json[ \t]+usage-context[^\n]*\n([\s\S]*?)```/gi;

function parseUsageAnswer(text: string): UsageContext | null {
  const body = [...text.matchAll(FENCE)].pop()?.[1];
  if (!body) return null;
  try {
    return readUsageContext(JSON.parse(body));
  } catch {
    return null;
  }
}

/**
 * Ask for the usage context. A failed or unreadable answer never stops the round.
 *
 * @param input - The instruction's inputs / 指示の入力
 * @param generate - Sends a prompt to the model / モデルへの送信
 * @param taskId - Task, for the log / ログ用のタスク
 * @returns The context, or null to draw the mocks without it / 使えなければ null
 */
export async function askUsageContext(
  input: UsagePromptInput,
  generate: (prompt: string) => Promise<string | null>,
  taskId: number,
): Promise<UsageContext | null> {
  try {
    const context = parseUsageAnswer((await generate(buildUsageContextPrompt(input))) ?? '');
    if (!context) log.warn({ taskId }, '[screen-mock] usage context unreadable; section omitted');
    return context;
  } catch (err) {
    log.warn({ err, taskId }, '[screen-mock] usage context failed; section omitted');
    return null;
  }
}
