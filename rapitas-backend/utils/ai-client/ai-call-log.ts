/**
 * AI Call Log
 *
 * Appends one whitelisted JSON line per auxiliary AI call to the daily
 * `ai-calls-<date>.ndjson` so token spend can be counted per call site.
 * NOT responsible for prompt/response bodies (never recorded) or log rotation.
 */
import { appendFileSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { AIRequestOptions, AIResponse } from './types';

/** Call-site names passed as `AIRequestOptions.caller`. */
export const AI_CALLER = {
  planGrowth: 'plan-growth',
  planDecision: 'plan-decision',
  errorDiagnosis: 'error-diagnosis',
  contradiction: 'contradiction',
  diffReview: 'diff-review',
} as const;

const CALLER_PATTERN = /^[A-Za-z0-9._-]+$/;
const CALLER_MAX_LENGTH = 64;

/** One record; only these fields ever reach the file. */
export interface AiCallRecord {
  caller?: string | null;
  provider: string;
  model: string | null | undefined;
  inputTokens?: number | null;
  outputTokens?: number | null;
  durationMs: number;
  ok: boolean;
}

/**
 * Normalise a caller name so IDs, paths or user input cannot leak into the log.
 *
 * @param caller - Raw name from the call site. / 呼び出し側の名前
 * @returns Safe name, or `unknown`. / 安全な名前（不正なら unknown）
 */
export function sanitizeCaller(caller: unknown): string {
  if (typeof caller !== 'string' || !CALLER_PATTERN.test(caller)) return 'unknown';
  return caller.slice(0, CALLER_MAX_LENGTH);
}

/**
 * Resolve today's log path, the same way the cycle log does (RAPITAS_DATA_DIR first).
 *
 * @param now - Clock override for tests. / テスト用の時刻
 * @returns Absolute file path. / ログファイルのパス
 */
export function getAiCallLogPath(now: Date = new Date()): string {
  const override = process.env.RAPITAS_DATA_DIR;
  const base = override && override.trim().length > 0 ? override : join(homedir(), '.rapitas');
  const stamp = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  return join(base, 'logs', `ai-calls-${stamp}.ndjson`);
}

/**
 * Append one record. Never throws — observation must not change the call's outcome.
 *
 * @param rec - The call's facts. / 呼び出しの事実
 */
export function recordAiCall(rec: AiCallRecord): void {
  try {
    const now = new Date();
    // NOTE: Whitelist assembly — extra fields on `rec` (e.g. bodies) are dropped on purpose.
    const line = {
      t: now.toISOString(),
      caller: sanitizeCaller(rec.caller),
      provider: rec.provider,
      model: rec.model ?? null,
      inputTokens: rec.inputTokens ?? null,
      outputTokens: rec.outputTokens ?? null,
      durationMs: rec.durationMs,
      ok: rec.ok,
    };
    const path = getAiCallLogPath(now);
    mkdirSync(dirname(path), { recursive: true });
    appendFileSync(path, `${JSON.stringify(line)}\n`);
  } catch {
    // Swallowed: a failed write must not fail the AI call.
  }
}

/**
 * Run `fn` and record one line for it, returning its result or rethrowing its error unchanged.
 *
 * @param options - The request (only provider/model/caller are read). / リクエスト
 * @param fn - The real call. / 実際の呼び出し
 * @returns Whatever `fn` returns. / fn の戻り値
 */
export async function withAiCallLog(
  options: AIRequestOptions,
  fn: (options: AIRequestOptions) => Promise<AIResponse>,
): Promise<AIResponse> {
  const started = Date.now();
  let result: AIResponse;
  try {
    result = await fn(options);
  } catch (err) {
    recordAiCall({
      caller: options.caller,
      provider: options.provider || 'claude',
      model: options.model,
      durationMs: Date.now() - started,
      ok: false,
    });
    throw err;
  }
  recordAiCall({
    caller: options.caller,
    provider: options.provider || 'claude',
    model: result.modelName ?? options.model,
    inputTokens: result.inputTokens,
    outputTokens: result.outputTokens,
    durationMs: Date.now() - started,
    ok: true,
  });
  return result;
}
