/**
 * preference-local-model
 *
 * The only model call of the preference scan, and it reaches a local model or
 * nothing: what the user said to ラピ must not leave the machine without their
 * say-so. Not responsible for choosing materials or for storing candidates.
 *
 * NOTE: Deliberately does not use the shared AI client's `provider: 'ollama'`
 * path, which falls back to a CLI or a paid API when the local model is off or
 * fails. A refusal here means "skip this pass and try again next time".
 */
import { getOllamaUrl } from '../../../utils/ai-client/credentials';
import { callOllama } from '../../../utils/ai-client/ollama-provider';
import { ensureLocalLLM, isLocalLLMEnabled } from '../../local-llm/local-llm-manager';

/** Thrown when no local model can answer; the pass is skipped, not degraded. */
export class LocalModelUnavailableError extends Error {
  constructor(message = 'local model unavailable') {
    super(message);
    this.name = 'LocalModelUnavailableError';
  }
}

/** The narrow surface the scan needs. */
export interface LocalModel {
  isAvailable(): boolean;
  complete(system: string, user: string): Promise<string>;
}

/** Replaceable pieces, so a test never reaches a model. */
export interface LocalModelDeps {
  isEnabled: () => boolean;
  getUrl: () => Promise<string>;
  ensure: (url: string) => Promise<{ url: string; model: string }>;
  call: (url: string, model: string, system: string, user: string) => Promise<string>;
}

const MAX_TOKENS = 600;

const defaultDeps: LocalModelDeps = {
  isEnabled: isLocalLLMEnabled,
  getUrl: getOllamaUrl,
  ensure: (url) => ensureLocalLLM(url),
  call: async (url, model, system, user) =>
    (await callOllama(url, model, [{ role: 'user', content: user }], system, MAX_TOKENS)).content,
};

/**
 * Build the local-only model.
 *
 * @param deps - Replaceable pieces / 差し替え可能な部品
 * @returns A model that throws {@link LocalModelUnavailableError} when disabled / ローカル専用のモデル
 */
export function createLocalModel(deps: Partial<LocalModelDeps> = {}): LocalModel {
  const d = { ...defaultDeps, ...deps };
  return {
    isAvailable: () => d.isEnabled(),
    async complete(system, user) {
      if (!d.isEnabled()) throw new LocalModelUnavailableError('local model is disabled');
      const url = await d.getUrl();
      const local = await d.ensure(url);
      return d.call(local.url, local.model, system, user);
    },
  };
}

const RULES = `好みは利用者本人の行動から読み取れる事実だけを、日本語の1文（120字以内）で書く。
個人を特定する情報、鍵やパスワード、推測は書かない。根拠が弱いときは何も返さない。
出力はJSONのみ。`;

/** Instruction for a stretch of conversation. */
export const CONVERSATION_SYSTEM = `ラピと利用者の会話から、利用者がラピの提案を断った・言い直した・直した箇所を探し、そこから分かる利用者の好みを返す。
各候補には根拠にした利用者の発言の番号（[id]）を必ず付ける。ラピの発言は根拠にしない。
${RULES}
形式: {"candidates":[{"preference":"...","evidenceMessageIds":[12]}]}`;

/** Instruction for an edit, a decline or an answer reason. */
export const WRITEUP_SYSTEM = `利用者が行った1つの行動（提案の書き換え、提案の断り、回答に書いた理由）から、分かる好みを返す。
${RULES}
形式: {"preference":"..."}。好みと言えないときは {"preference":null}`;

const clip = (text: string) => Array.from(text.trim()).slice(0, 120).join('');

function parseJson(text: string): Record<string, unknown> | null {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const value: unknown = JSON.parse(text.slice(start, end + 1));
    return value && typeof value === 'object' ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * Read a conversation answer.
 *
 * @param text - Raw model output / モデルの出力
 * @returns Candidates, or null when the output is not the agreed shape / 候補（形が違えば null）
 */
export function parseCandidates(
  text: string,
): { preference: string; evidenceMessageIds: number[] }[] | null {
  const list = parseJson(text)?.candidates;
  if (!Array.isArray(list)) return null;
  return list.flatMap((item) => {
    const entry = item as { preference?: unknown; evidenceMessageIds?: unknown } | null;
    if (typeof entry?.preference !== 'string' || !Array.isArray(entry.evidenceMessageIds))
      return [];
    const preference = clip(entry.preference);
    const ids = entry.evidenceMessageIds.filter((id): id is number => Number.isInteger(id));
    return preference ? [{ preference, evidenceMessageIds: ids }] : [];
  });
}

/**
 * Read a single-preference answer.
 *
 * @param text - Raw model output / モデルの出力
 * @returns `{preference}` (null when none), or null when unreadable / 好み（読めなければ null）
 */
export function parsePreference(text: string): { preference: string | null } | null {
  const value = parseJson(text)?.preference;
  if (value === null) return { preference: null };
  if (typeof value !== 'string') return null;
  return { preference: clip(value) || null };
}
