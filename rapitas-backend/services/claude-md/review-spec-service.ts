/**
 * ReviewSpecService
 *
 * Reviews a generated specification: mechanical findings plus the decisions a
 * developer would otherwise have to guess. Moved from the Next.js route
 * review-spec; HTTP wiring lives in routes/ai/claude-md.
 */
import { createLogger } from '../../config/logger';
import { aiRateLimiter } from '../../middleware/rate-limiter';
import { sendAIMessage } from '../../utils/ai-client';
import { parseReviewQuestions, reviewSystemPrompt, type ReviewSpecResult } from './review-prompt';

const log = createLogger('claude-md:review-spec');

/** Same bound /ai/chat puts on `message`. */
const MAX_MESSAGE_CHARS = 100_000;

/** Status and JSON body of a window. */
export interface ServiceReply {
  status: number;
  body: unknown;
}

/** HTTP call the services make to this same server. */
export type SelfFetch = (url: string, init: RequestInit) => Promise<Response>;

/** Replaceable collaborators of {@link reviewSpec}. */
export interface ReviewSpecDeps {
  fetch?: SelfFetch;
  sendAi?: typeof sendAIMessage;
  /** False when the call is over the rate limit. / 制限超過なら false */
  allowAiCall?: () => boolean;
}

/** Documents to review; the wizard sends whatever it has. */
interface ReviewSpecRequest {
  requirements?: string;
  design?: string;
  adr?: string;
}

/**
 * Base URL of this server, read per call so a non-default PORT is honoured.
 *
 * @returns Loopback base URL / このサーバーの URL
 */
export const selfBackendUrl = (): string => `http://127.0.0.1:${process.env.PORT || '3001'}`;

/** Resolved at call time so a replaced `globalThis.fetch` still applies. */
export const globalSelfFetch: SelfFetch = (url, init) => globalThis.fetch(url, init);

// NOTE: 'local' is the bucket /ai/chat used for this call, which carried no
// x-forwarded-for header. The status it would set is discarded here.
const allowByAiLimiter = () => aiRateLimiter({ headers: {} }, 'local');

/** Mechanical findings from the backend checker, or [] when it is unreachable. */
async function fetchFindings(
  body: ReviewSpecRequest,
  fetch: SelfFetch,
): Promise<Pick<ReviewSpecResult, 'findings' | 'implementable'>> {
  try {
    const res = await fetch(`${selfBackendUrl()}/organization/spec-consistency`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = (await res.json()) as { findings?: unknown; implementable?: unknown };
    return {
      findings: Array.isArray(data.findings) ? data.findings : [],
      implementable: data.implementable !== false,
    };
  } catch (error) {
    // NOTE: Fails OPEN on implementable. The checker being unreachable is an
    // infrastructure problem, and blocking the user's own project on it would
    // be worse than showing a review without the mechanical half.
    log.warn({ err: error }, 'spec-consistency check unavailable');
    return { findings: [], implementable: true };
  }
}

/** The model's judgement questions, or [] with a reason when the round fails. */
async function fetchQuestions(
  body: ReviewSpecRequest,
  sendAi: typeof sendAIMessage,
  allowAiCall: () => boolean,
): Promise<Pick<ReviewSpecResult, 'questions' | 'degradedReason'>> {
  // NOTE: Built outside the try: a `null` body must fail the whole request.
  const message = [
    '## requirements.md',
    body.requirements ?? '(なし)',
    '',
    '## design.md',
    body.design ?? '(なし)',
    '',
    '## adr.md',
    body.adr ?? '(なし)',
  ].join('\n');

  try {
    // Order follows /ai/chat: the schema bound, then the limiter.
    if (message.length > MAX_MESSAGE_CHARS) throw new Error('message too long');
    if (!allowAiCall()) throw new Error('rate limit exceeded');
    const response = await sendAi({
      provider: 'claude',
      model: undefined,
      messages: [{ role: 'user', content: message }],
      systemPrompt: reviewSystemPrompt,
      timeoutMs: undefined,
    });
    const questions = parseReviewQuestions(String(response.content ?? ''));
    return questions.length > 0
      ? { questions }
      : { questions: [], degradedReason: 'AIが確認事項を返しませんでした' };
  } catch (error) {
    log.warn({ err: error }, 'review question round failed');
    return { questions: [], degradedReason: 'AIへの問い合わせに失敗しました' };
  }
}

/**
 * Review a generated specification.
 *
 * Both halves degrade independently, so a failure in one still returns the
 * other.
 *
 * @param rawBody - Unparsed request body / 未解析の要求本文
 * @param deps - Test seams / テスト用の差し替え
 * @returns 200 with the review; 500 for an unreadable body / 状態と本文
 */
export async function reviewSpec(
  rawBody: string,
  deps: ReviewSpecDeps = {},
): Promise<ServiceReply> {
  const { fetch = globalSelfFetch, sendAi = sendAIMessage, allowAiCall = allowByAiLimiter } = deps;
  try {
    const body = JSON.parse(rawBody) as ReviewSpecRequest;
    const [mechanical, judged] = await Promise.all([
      fetchFindings(body, fetch),
      fetchQuestions(body, sendAi, allowAiCall),
    ]);
    const result: ReviewSpecResult = { ...mechanical, ...judged };
    return { status: 200, body: result };
  } catch (error) {
    log.error({ err: error }, 'review-spec failed');
    return { status: 500, body: { error: 'review failed' } };
  }
}
