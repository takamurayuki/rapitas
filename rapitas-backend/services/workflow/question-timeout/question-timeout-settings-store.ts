/**
 * Question Timeout Settings Store
 *
 * File-backed persistence of the question auto-answer settings (task 1654):
 * whether the pass runs, how many minutes a question waits, and when the
 * feature was (last) switched on. Lives in RAPITAS_DATA_DIR (default
 * ~/.rapitas) because the settings need no Prisma column (no schema change),
 * the same place as retro-settings-store.ts. Not responsible for the pass.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'fs';
import { homedir } from 'os';
import { dirname, join } from 'path';

/** Default wait before a question is handled (the user asked for 15 minutes). */
export const DEFAULT_QUESTION_AUTO_ANSWER_MINUTES = 15;
/** Lowest wait the settings screen may save. */
// NOTE: Lowered from 5 on 2026-12-15: the operator judged 15 minutes too long and asked
// for 3. Not lower: the reconciler leaves a fresh pause alone for two minutes.
export const MIN_QUESTION_AUTO_ANSWER_MINUTES = 3;
/** Highest wait the settings screen may save. */
export const MAX_QUESTION_AUTO_ANSWER_MINUTES = 240;

const ENV_KEY = 'RAPITAS_QUESTION_AUTO_ANSWER_MS';

/** Persisted settings. */
export interface QuestionTimeoutSettings {
  /** Whether new adoptions, holds and notices happen. / 機能が有効か */
  enabled: boolean;
  /** Minutes a question waits. / 待つ時間（分） */
  minutes: number;
  /**
   * Epoch ms the feature was switched on; the wait never starts before it, so
   * questions already waiting at roll-out are not handled all at once.
   * / 有効にした時刻
   */
  enabledAt: number;
}

function settingsFile(): string {
  const dir = process.env.RAPITAS_DATA_DIR?.trim() || join(homedir(), '.rapitas');
  return join(dir, '.question-auto-answer.json');
}

function persist(settings: QuestionTimeoutSettings): boolean {
  try {
    const file = settingsFile();
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(settings));
    return true;
  } catch {
    return false;
  }
}

/**
 * Validate a minutes value from the settings screen.
 *
 * @param value - Raw value / 入力値
 * @returns The integer when it is within 3..240, otherwise null / 範囲内の整数、範囲外は null
 */
export function normalizeQuestionAutoAnswerMinutes(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isInteger(value)) return null;
  if (value < MIN_QUESTION_AUTO_ANSWER_MINUTES || value > MAX_QUESTION_AUTO_ANSWER_MINUTES) {
    return null;
  }
  return value;
}

/**
 * Read the settings. An absent or broken file yields the defaults (on, 15
 * minutes, switched on now) and the defaults are written, so `enabledAt`
 * stays fixed across restarts.
 *
 * @param nowMs - Current time (injectable for tests) / 現在時刻
 * @returns The settings / 設定
 */
export function readQuestionTimeoutSettings(nowMs: number = Date.now()): QuestionTimeoutSettings {
  let raw: Record<string, unknown> | null = null;
  try {
    const parsed: unknown = JSON.parse(readFileSync(settingsFile(), 'utf8'));
    if (parsed && typeof parsed === 'object') raw = parsed as Record<string, unknown>;
  } catch {
    raw = null;
  }
  const settings: QuestionTimeoutSettings = {
    enabled: typeof raw?.enabled === 'boolean' ? raw.enabled : true,
    minutes:
      normalizeQuestionAutoAnswerMinutes(raw?.minutes) ?? DEFAULT_QUESTION_AUTO_ANSWER_MINUTES,
    enabledAt:
      typeof raw?.enabledAt === 'number' && Number.isFinite(raw.enabledAt) ? raw.enabledAt : nowMs,
  };
  const complete =
    raw !== null &&
    raw.enabled === settings.enabled &&
    raw.minutes === settings.minutes &&
    raw.enabledAt === settings.enabledAt;
  if (!complete) persist(settings);
  return settings;
}

/**
 * Save a change. Turning the feature on (false to true) moves `enabledAt` to
 * now. `minutes` must already be validated with
 * {@link normalizeQuestionAutoAnswerMinutes}.
 *
 * @param patch - Fields to change / 変更する項目
 * @param nowMs - Current time (injectable for tests) / 現在時刻
 * @returns True when the file was written / 保存できたか
 */
export function writeQuestionTimeoutSettings(
  patch: { enabled?: boolean; minutes?: number },
  nowMs: number = Date.now(),
): boolean {
  const current = readQuestionTimeoutSettings(nowMs);
  const switchedOn = patch.enabled === true && !current.enabled;
  return persist({
    enabled: patch.enabled ?? current.enabled,
    minutes: patch.minutes ?? current.minutes,
    enabledAt: switchedOn ? nowMs : current.enabledAt,
  });
}

/** Parse the env override in ms; only a plain positive integer counts. */
function parseEnvMs(env: Record<string, string | undefined>): number | null {
  const raw = env[ENV_KEY]?.trim();
  // NOTE: Digits only — parseInt would accept 5e2 or 15abc (see the coercion lesson).
  if (!raw || !/^\d+$/.test(raw)) return null;
  const ms = Number(raw);
  return Number.isSafeInteger(ms) && ms > 0 ? ms : null;
}

/**
 * The env override shown on the settings screen, in minutes.
 *
 * @param env - Environment / 環境変数
 * @returns Minutes (one decimal) when RAPITAS_QUESTION_AUTO_ANSWER_MS is valid, else null / 上書き中の分
 */
export function parseEnvQuestionAutoAnswerMinutes(
  env: Record<string, string | undefined> = process.env,
): number | null {
  const ms = parseEnvMs(env);
  return ms === null ? null : Math.round((ms / 60_000) * 10) / 10;
}

/**
 * The wait the pass uses: the env override when valid, else the saved minutes.
 *
 * @param settings - Saved settings / 保存済みの設定
 * @param env - Environment / 環境変数
 * @returns Wait in ms / 待つ時間（ミリ秒）
 */
export function resolveEffectiveTimeoutMs(
  settings: QuestionTimeoutSettings,
  env: Record<string, string | undefined> = process.env,
): number {
  return parseEnvMs(env) ?? settings.minutes * 60_000;
}
