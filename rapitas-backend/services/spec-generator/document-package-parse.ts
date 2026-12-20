/**
 * document-package-parse
 *
 * Reads one stage's model answer into that stage's fields. Each parser returns
 * null when the answer is unreadable, which the stage runner turns into one retry.
 * NOT responsible for calling the model or for what replaces a failed stage.
 */
import type { ScaffoldFile } from './document-package-prompt';

/** Fields stage 2 produces. / 段階2の出力 */
export interface DesignFields {
  design: string;
  adr: string;
  tech_rationale: string;
}

type Raw = Record<string, unknown>;

/**
 * Pull the JSON object out of an answer, tolerating code fences and surrounding
 * prose. / コードフェンスや前後の文章を許容してJSONを取り出す。
 *
 * @param content - Raw model text / モデルの生の応答
 * @param anchorKey - A key the object must contain, used to find it inside prose / 前後の文章の中から探す目印のキー
 * @returns The parsed object, or null / 読めたオブジェクト、読めなければ null
 */
export function extractJsonObject(content: string, anchorKey: string): Raw | null {
  const cleaned = content
    .trim()
    .replace(/^```(?:json)?\s*\n?/i, '')
    .replace(/\n?```\s*$/i, '')
    .trim();
  const asObject = (value: unknown): Raw | null =>
    value && typeof value === 'object' && !Array.isArray(value) ? (value as Raw) : null;
  try {
    return asObject(JSON.parse(cleaned));
  } catch {
    // NOTE: The anchor key keeps the greedy match from grabbing an unrelated brace pair.
    const match = cleaned.match(new RegExp(`\\{[\\s\\S]*"${anchorKey}"[\\s\\S]*\\}`));
    if (match) {
      try {
        return asObject(JSON.parse(match[0]));
      } catch {
        // Fall through
      }
    }
  }
  return null;
}

const nonEmpty = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;

/**
 * Keep only well-shaped skeleton entries. Paths are NOT validated here — the
 * backend writer owns that and is the single place it can be trusted — but a
 * malformed array must not reach it as `undefined.path`.
 *
 * @param raw - The `scaffold` value as parsed / 解析した scaffold の値
 * @returns The well-formed entries / 形の正しい要素
 */
export function acceptScaffold(raw: unknown): ScaffoldFile[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (f): f is ScaffoldFile =>
      !!f &&
      typeof (f as ScaffoldFile).path === 'string' &&
      (f as ScaffoldFile).path.trim().length > 0 &&
      typeof (f as ScaffoldFile).content === 'string',
  );
}

/** Stage 1: readable when `requirements` is a non-empty string. / 段階1の解釈 */
export function parseRequirements(content: string): { requirements: string } | null {
  const raw = extractJsonObject(content, 'requirements');
  return raw && nonEmpty(raw.requirements) ? { requirements: raw.requirements } : null;
}

/**
 * Stage 2: readable when `design` is non-empty. A missing `adr` or
 * `tech_rationale` is tolerated as empty — three good documents are still worth
 * shipping and the empty tab is visible in the wizard.
 */
export function parseDesign(content: string): DesignFields | null {
  const raw = extractJsonObject(content, 'design');
  if (!raw || !nonEmpty(raw.design)) return null;
  return {
    design: raw.design,
    adr: typeof raw.adr === 'string' ? raw.adr : '',
    tech_rationale: typeof raw.tech_rationale === 'string' ? raw.tech_rationale : '',
  };
}

/** Stage 3: readable when `claude_md` is a non-empty string. / 段階3の解釈 */
export function parseClaudeMd(content: string): { claude_md: string } | null {
  const raw = extractJsonObject(content, 'claude_md');
  return raw && nonEmpty(raw.claude_md) ? { claude_md: raw.claude_md } : null;
}

/**
 * Stage 4: readable when `scaffold` is an array. An empty array (or one whose
 * entries are all malformed) still counts as read — it is the same 0-file result
 * the failure path would give, and retrying cannot improve it.
 */
export function parseScaffold(content: string): { scaffold: ScaffoldFile[] } | null {
  const raw = extractJsonObject(content, 'scaffold');
  return raw && Array.isArray(raw.scaffold) ? { scaffold: acceptScaffold(raw.scaffold) } : null;
}
