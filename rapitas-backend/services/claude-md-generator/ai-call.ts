/**
 * ClaudeMdGeneratorAiCall
 *
 * Asks the model on behalf of the "generate CLAUDE.md" windows, applying the
 * same limits and options POST /ai/chat applies, without a second HTTP hop.
 * Not responsible for building prompts or reading the reply.
 */
import { createLogger } from '../../config/logger';
import { aiRateLimiter } from '../../middleware/rate-limiter';
import { sendAIMessage } from '../../utils/ai-client';

const log = createLogger('claude-md-generator:ai-call');

/** Same bound /ai/chat's body schema puts on `message` and `systemPrompt`. */
const MAX_INPUT_CHARS = 100_000;

/** One question to the model. */
export interface AskInput {
  message: string;
  systemPrompt: string;
  /** How long the caller waits for the reply. / 呼び出し元が待つ時間 */
  timeoutMs: number;
}

/** `rejected` is what /ai/chat answered non-2xx for; `empty` a 2xx without text. */
export type AskResult = { kind: 'ok'; text: string } | { kind: 'rejected' } | { kind: 'empty' };

/** Signature the services depend on, so tests can inject one. */
export type Ask = (input: AskInput) => Promise<AskResult>;

/** Replaceable collaborators of {@link askAi}. */
export interface AskDeps {
  send?: typeof sendAIMessage;
  /** False when the call is over the rate limit. / 制限超過なら false */
  allow?: () => boolean;
}

// NOTE: 'local' is the bucket /ai/chat used for these calls, which carried no
// x-forwarded-for header. The status it would set is discarded here.
const allowByAiLimiter = () => aiRateLimiter({ headers: {} }, 'local');

/**
 * Send one prompt to the model.
 *
 * @param input - Prompt and deadline / プロンプトと時間切れ
 * @param deps - Test seams / テスト用の差し替え
 * @returns The reply, or why there is none / 応答、または得られなかった種類
 * @throws {DOMException} `TimeoutError` once `timeoutMs` passes. The model call
 *   itself is not aborted, as before. / 時間切れの場合
 */
export async function askAi(input: AskInput, deps: AskDeps = {}): Promise<AskResult> {
  const { message, systemPrompt, timeoutMs } = input;
  const { send = sendAIMessage, allow = allowByAiLimiter } = deps;

  // Order follows /ai/chat: schema bounds, then the limiter, then the blank check.
  if (message.length > MAX_INPUT_CHARS || systemPrompt.length > MAX_INPUT_CHARS) {
    return { kind: 'rejected' };
  }
  if (!allow() || message.trim() === '') return { kind: 'rejected' };

  // NOTE: Failures are turned into a value here so that a provider error (even
  // one named TimeoutError) stays `rejected`, and a late failure after the
  // deadline cannot surface as an unhandled rejection.
  const attempt: Promise<AskResult> = (async () => {
    try {
      const response = await send({
        provider: 'claude',
        model: undefined,
        messages: [{ role: 'user', content: message }],
        systemPrompt,
        timeoutMs: undefined,
      });
      return response.content ? { kind: 'ok', text: response.content } : { kind: 'empty' };
    } catch (error) {
      log.error({ err: error }, 'AI Chat Error');
      return { kind: 'rejected' };
    }
  })();

  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new DOMException('AI timed out', 'TimeoutError')), timeoutMs);
  });
  try {
    return await Promise.race([attempt, deadline]);
  } finally {
    clearTimeout(timer);
  }
}
