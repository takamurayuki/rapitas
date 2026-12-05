/**
 * intent-shadow
 *
 * Sends the intent-routing prompt to a local Ollama model as well, and records
 * whether its label matches the primary (claude CLI) one. Never decides
 * anything: its result goes to the record only, and no caller waits for it.
 */
import { cpus } from 'node:os';
import { createLogger } from '../../../config/logger';
import { getAuxAiMode } from '../../../utils/ai-client/aux-ai-mode';
import { appendIntentShadowRecord, type IntentShadowSkipReason } from './intent-shadow-records';

const log = createLogger('intent-shadow');

/** Limit for the whole shadow run: probe, URL lookup and model call. */
export const INTENT_SHADOW_TIMEOUT_MS = 5000;

// Names that cannot chat; one listed first would otherwise fail every call.
const EMBEDDING_MODEL_RE = /embed|bge-|minilm/i;

/** What the router hands over about the call it just made. */
export interface IntentShadowInput {
  systemPrompt: string;
  userContent: string;
  primaryRaw: { intent?: unknown } | null;
  primaryMs: number;
  hasOpenTask: boolean;
  allowed: readonly string[];
  /** The router's own reply parser, passed in to avoid an import cycle. */
  parse: (text: string) => { intent?: unknown } | null;
}

type Outcome =
  | { status: 'compared'; shadowLabel: string }
  | { status: 'skipped'; reason: IntentShadowSkipReason };

const inFlight = new Set<Promise<void>>();
let timeoutMs = INTENT_SHADOW_TIMEOUT_MS;

/** @returns true only for RAPITAS_AUX_SHADOW_LOCAL=1. / 影の実行が有効か */
export function isIntentShadowEnabled(): boolean {
  return process.env.RAPITAS_AUX_SHADOW_LOCAL === '1';
}

/**
 * Shorten the limit (tests only).
 *
 * @param ms - Limit, or omit to restore the default. / 上限、省略で既定に戻す
 */
export function setIntentShadowTimeout(ms: number = INTENT_SHADOW_TIMEOUT_MS): void {
  timeoutMs = ms;
}

/** Resolve once every started shadow run has finished (tests only). */
export async function waitForIntentShadows(): Promise<void> {
  await Promise.all([...inFlight]);
}

/**
 * The label compared on both sides. Anything the router treats as "no
 * destination" is `unknown`, which also keeps invented strings out of the log.
 */
function toLabel(raw: { intent?: unknown } | null, input: IntentShadowInput): string | null {
  const intent = raw?.intent;
  if (typeof intent !== 'string') return null;
  if (!input.allowed.includes(intent)) return 'unknown';
  if (intent === 'consult' && !input.hasOpenTask) return 'unknown';
  return intent;
}

const skip = (reason: IntentShadowSkipReason): Outcome => ({ status: 'skipped', reason });

async function attempt(
  input: IntentShadowInput,
  signal: AbortSignal,
  chosen: { model: string | null },
): Promise<Outcome> {
  // NOTE: loaded here so the router pulls in no database while the run is off.
  const { isLocalLLMEnabled } = await import('../../local-llm/local-llm-manager');
  // Otherwise the primary answer did not come from the CLI and the rate means nothing.
  if (getAuxAiMode() !== 'cli' || isLocalLLMEnabled()) return skip('baseline_not_cli');

  const { probeOllama } = await import('../../ai/model-discovery/probes/ollama-probe');
  const probe = await probeOllama();
  if (!probe.available) return skip('unavailable');
  const names = probe.models.map((m) => m.id).filter((id) => !EMBEDDING_MODEL_RE.test(id));
  const model = names.find((id) => id.includes('qwen')) ?? names[0];
  if (!model) return skip('no_model');
  chosen.model = model;

  const { getOllamaUrl } = await import('../../../utils/ai-client/credentials');
  const baseUrl = (await getOllamaUrl()).replace(/\/$/, '');
  if (signal.aborted) return skip('timeout');

  // NOTE: own fetch rather than callOllama — that one cannot be aborted and
  // would keep holding the shared inference semaphore past the limit.
  const response = await fetch(`${baseUrl}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal,
    body: JSON.stringify({
      model,
      stream: false,
      keep_alive: '30m',
      messages: [
        { role: 'system', content: input.systemPrompt },
        { role: 'user', content: input.userContent },
      ],
      // Same sampling as ollama-provider.ts, so this measures what a switch would run.
      options: {
        temperature: 0,
        seed: 42,
        num_ctx: 4096,
        num_predict: 256,
        num_thread: Math.max(1, Math.floor((cpus().length || 4) / 2)),
      },
    }),
  });
  if (!response.ok) return skip('http_error');
  const body = (await response.json().catch(() => null)) as {
    message?: { content?: unknown };
  } | null;
  const content = body?.message?.content;
  if (typeof content !== 'string' || !content) return skip('unparseable');
  const shadowLabel = toLabel(input.parse(content), input);
  return shadowLabel === null ? skip('unparseable') : { status: 'compared', shadowLabel };
}

async function runShadow(
  input: IntentShadowInput,
  primaryLabel: string,
  at: string,
): Promise<void> {
  const started = performance.now();
  const controller = new AbortController();
  const chosen: { model: string | null } = { model: null };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<Outcome>((resolve) => {
    timer = setTimeout(() => {
      // Resolve before aborting, so the abort rejection cannot win as 'error'.
      resolve(skip('timeout'));
      controller.abort();
    }, timeoutMs);
  });
  const outcome = await Promise.race([
    attempt(input, controller.signal, chosen).catch(() => skip('error')),
    deadline,
  ]);
  clearTimeout(timer);

  const base = {
    v: 1 as const,
    at,
    primaryLabel,
    primaryMs: Math.round(input.primaryMs),
    shadowMs: Math.round(performance.now() - started),
  };
  // The only place a record is written: one per started run.
  await appendIntentShadowRecord(
    outcome.status === 'compared' && chosen.model
      ? { ...base, status: 'compared', model: chosen.model, shadowLabel: outcome.shadowLabel }
      : {
          ...base,
          status: 'skipped',
          reason: outcome.status === 'skipped' ? outcome.reason : 'error',
          model: chosen.model,
        },
  );
}

/**
 * Start a shadow run in the background. Does nothing when disabled or when the
 * primary reply carries no label to compare against. Never throws.
 *
 * @param input - The primary call's prompt, parsed reply and timing. / 本番の呼び出し内容と結果
 */
export function startIntentShadow(input: IntentShadowInput): void {
  try {
    if (!isIntentShadowEnabled()) return;
    const primaryLabel = toLabel(input.primaryRaw, input);
    if (primaryLabel === null) return;
    const run: Promise<void> = runShadow(input, primaryLabel, new Date().toISOString())
      .catch(() => log.warn('intent shadow run failed'))
      .finally(() => inFlight.delete(run));
    inFlight.add(run);
  } catch {
    log.warn('intent shadow run could not start');
  }
}
