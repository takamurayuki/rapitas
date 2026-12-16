/**
 * document-package-stages
 *
 * Runs one generation stage: calls the model with the time left until the shared
 * deadline, and retries once when the answer is unusable.
 * NOT responsible for what happens when a stage still fails (the caller decides
 * which template replaces it) or for the rate-limit slot (taken once per generation).
 */
import { createLogger } from '../../config/logger';
import { sendAIMessage } from '../../utils/ai-client';
import { STAGE_PROMPTS, type StageKey } from './document-package-stage-prompts';

const log = createLogger('claude-md-generator:document-package-stages');

// NOTE: Measured on 2026-10-08: the four documents took 155s on Sonnet
// uncontended, but 449s when another CLI call was running against the same
// subscription, so the per-call cap is the provider's own ceiling (600s).
export const CLI_TIMEOUT_MS = 600_000;

/** Reason when the shared deadline passed before or during a call. */
export const TIMEOUT_REASON = 'AI呼び出しが失敗しました: The operation was aborted due to timeout';
/** Reason when the answer could not be read as the stage's JSON. */
export const UNREADABLE_REASON = 'AIの応答を4文書JSONとして解釈できませんでした';

/** Result of one stage after its retry. / 再試行後の段階の結果 */
export type StageOutcome<T> = { ok: true; value: T } | { ok: false; reason: string };

/** Wraps a provider failure the way /ai/chat reported it. */
export const rejected = (detail: string): string => `バックエンドがエラーを返しました: ${detail}`;

type Attempt<T> = { value: T } | { reason: string; final: boolean };

async function askOnce<T>(
  key: StageKey,
  message: string,
  parse: (content: string) => T | null,
  timeoutMs: number,
): Promise<Attempt<T>> {
  let content: string;
  try {
    const response = await sendAIMessage({
      provider: 'claude',
      // NOTE: Must be requested explicitly. An unspecified model maps to Haiku
      // for aux calls, too light for weighing the ADR trade-offs. A full model
      // id so the API-mode provider resolves it too.
      model: 'claude-sonnet-5',
      messages: [{ role: 'user', content: message }],
      systemPrompt: STAGE_PROMPTS[key],
      timeoutMs,
    });
    content = response.content;
  } catch (error) {
    log.error({ err: error, stage: key }, 'AI Chat Error');
    return {
      reason: rejected(
        error instanceof Error ? error.message : 'AIとの通信中にエラーが発生しました',
      ),
      final: false,
    };
  }
  if (!content) return { reason: rejected('unknown'), final: false };
  const value = parse(content);
  return value ? { value } : { reason: UNREADABLE_REASON, final: false };
}

/** One attempt cut at `remaining` ms; a cut is final because no time is left to retry. */
async function attempt<T>(
  key: StageKey,
  message: string,
  parse: (content: string) => T | null,
  remaining: number,
): Promise<Attempt<T>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cut = new Promise<Attempt<T>>((resolve) => {
    timer = setTimeout(() => resolve({ reason: TIMEOUT_REASON, final: true }), remaining);
  });
  try {
    // askOnce never rejects, so a late failure after the cut stays handled.
    return await Promise.race([
      askOnce(key, message, parse, Math.min(CLI_TIMEOUT_MS, remaining)),
      cut,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Run a stage, retrying once when the answer is unusable.
 *
 * @param key - Which stage's prompt to use / 使う段階のプロンプト
 * @param message - The user message, including earlier stages' output / 前の段階の出力を含む入力
 * @param parse - Reads the answer, null when unreadable / 応答の解釈（読めなければ null）
 * @param deadline - Absolute time (ms) by which the whole generation must end / 全体の期限（ms）
 * @param now - Clock, injectable for tests / 時計（テストで差し替え可）
 * @returns The parsed fields, or the last failure reason / 読めた値、または最後の失敗理由
 */
export async function runStage<T>(
  key: StageKey,
  message: string,
  parse: (content: string) => T | null,
  deadline: number,
  now: () => number,
): Promise<StageOutcome<T>> {
  let reason = TIMEOUT_REASON;
  for (let round = 0; round < 2; round++) {
    // Recomputed per call so later stages and retries get less time, not a fresh cap.
    const remaining = deadline - now();
    if (remaining <= 0) return { ok: false, reason: TIMEOUT_REASON };
    const result = await attempt(key, message, parse, remaining);
    if ('value' in result) return { ok: true, value: result.value };
    reason = result.reason;
    if (result.final) break;
  }
  return { ok: false, reason };
}
