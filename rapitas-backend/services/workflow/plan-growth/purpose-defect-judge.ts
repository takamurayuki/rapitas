/**
 * Purpose Defect Judge
 *
 * Asks the model whether the files a re-plan added fix a defect in the task's
 * own purpose (a safety task that does not yet keep things safe), the one
 * growth allowed without a person (task 1622). Anything it cannot judge is
 * `unknown`, which the gate carves out.
 */
import { AI_CALLER } from '../../../utils/ai-client/ai-call-log';
import { createLogger } from '../../../config/logger';

const log = createLogger('purpose-defect-judge');

/** Default upper bound of one judgement. */
export const PURPOSE_JUDGE_TIMEOUT_MS = 60_000;
/** Upper bound of the task text sent to the model. */
export const PURPOSE_JUDGE_MAX_INPUT_CHARS = 8_000;

/** Verdict of the judge. */
export interface PurposeDefectVerdict {
  verdict: 'purpose_defect' | 'not_purpose_defect' | 'unknown';
  reason: string;
}

/** What the judge reads. */
export interface PurposeDefectInput {
  title: string;
  description: string | null;
  /** Goal strings; may be empty. */
  goals: string[];
  addedFiles: string[];
  /** The answer, review note or revision that widened the plan. */
  originText: string;
}

const SYSTEM_PROMPT = [
  'あなたはタスクの範囲を判定する審査員です。',
  '計画の作り直しで追加されたファイルが、タスクの目的そのものの欠陥（目的が達成できていない状態）を直すために必要かを判定します。',
  '目的とは別の改善・別種の欠陥・あると良い対応は not_purpose_defect です。判断できなければ not_purpose_defect とします。',
  '出力は次の JSON だけにします: {"verdict":"purpose_defect"|"not_purpose_defect","reason":"判定の理由（1〜2文）"}',
].join('\n');

const SCOPE_HEADING_RE = /^##\s*このタスクの範囲\s*$/m;

function scopeOf(description: string): string {
  const m = SCOPE_HEADING_RE.exec(description);
  if (!m) return description;
  const rest = description.slice(m.index);
  const next = rest.slice(m[0].length).search(/^##\s/m);
  return next < 0 ? rest : rest.slice(0, m[0].length + next);
}

/**
 * Build the message sent to the model, capped at PURPOSE_JUDGE_MAX_INPUT_CHARS.
 * The description's scope section is preferred over the whole description.
 *
 * @param input - Task and the growth / タスクと増分
 * @returns The message / 送信する本文
 */
export function buildPurposeDefectMessage(input: PurposeDefectInput): string {
  const parts = [`# タスクの題\n${input.title}`];
  if (input.goals.length > 0) parts.push(`# 目的\n${input.goals.map((g) => `- ${g}`).join('\n')}`);
  parts.push(`# 追加されたファイル\n${input.addedFiles.map((f) => `- ${f}`).join('\n')}`);
  if (input.originText.trim()) parts.push(`# 範囲を広げた入力\n${input.originText.trim()}`);
  const head = parts.join('\n\n');
  const room = PURPOSE_JUDGE_MAX_INPUT_CHARS - head.length - '\n\n# タスクの説明\n'.length;
  const description = scopeOf(input.description ?? '').slice(0, Math.max(0, room));
  const message = description ? `${head}\n\n# タスクの説明\n${description}` : head;
  return message.slice(0, PURPOSE_JUDGE_MAX_INPUT_CHARS);
}

/**
 * Read the model's reply. Only a bare JSON object (optionally in one code
 * fence) with a known verdict and a non-empty reason is accepted.
 *
 * @param content - Raw reply / 応答
 * @returns Verdict; anything else is unknown / 判定（読めなければ unknown）
 */
export function parsePurposeDefectReply(content: string): PurposeDefectVerdict {
  const body = content
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/```$/, '')
    .trim();
  try {
    const v = JSON.parse(body) as { verdict?: unknown; reason?: unknown };
    const reason = typeof v.reason === 'string' ? v.reason.trim() : '';
    if ((v.verdict === 'purpose_defect' || v.verdict === 'not_purpose_defect') && reason) {
      return { verdict: v.verdict, reason };
    }
  } catch {
    // falls through to unknown
  }
  return { verdict: 'unknown', reason: 'unreadable_reply' };
}

/**
 * Judge whether the growth fixes a defect in the task's purpose.
 *
 * @param input - Task and the growth / タスクと増分
 * @param timeoutMs - Upper bound / 打ち切り時間
 * @returns Verdict; failures and timeouts are unknown / 判定（失敗・時間切れは unknown）
 */
export async function judgePurposeDefect(
  input: PurposeDefectInput,
  timeoutMs: number = PURPOSE_JUDGE_TIMEOUT_MS,
): Promise<PurposeDefectVerdict> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const call = (async () => {
      // NOTE: Loaded lazily — the gate sits on plan-auto-approve's import path,
      // and tests that mock a neighbour with a fixed export list must not break.
      const { sendAIMessage, getDefaultProvider, getDefaultModel } =
        await import('../../../utils/ai-client');
      const provider = await getDefaultProvider();
      return sendAIMessage({
        caller: AI_CALLER.planGrowth,
        provider,
        model: await getDefaultModel(provider),
        messages: [{ role: 'user', content: buildPurposeDefectMessage(input) }],
        systemPrompt: SYSTEM_PROMPT,
        maxTokens: 500,
        timeoutMs,
      });
    })();
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('purpose judge timed out')), timeoutMs);
    });
    const response = await Promise.race([call, timeout]);
    return parsePurposeDefectReply(response.content);
  } catch (err) {
    log.warn({ err }, '[purpose-defect-judge] judgement failed');
    return { verdict: 'unknown', reason: err instanceof Error ? err.message : 'judge_failed' };
  } finally {
    clearTimeout(timer);
  }
}
