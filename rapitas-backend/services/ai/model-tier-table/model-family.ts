/**
 * model-tier-table/model-family
 *
 * Reads vendor, family and version off the SHAPE of a model id only (never
 * free text), and compares versions numerically. Not responsible for looking
 * rows up (tier-table.ts) or for deciding to switch models (model-discovery).
 */
import type { ModelTierEntry, ModelVendor } from './tier-table-types';

/** Vendor, family and version tuple parsed from a model id. */
export interface ParsedModelId {
  vendor: ModelVendor;
  /** Line within the vendor (sonnet, sol, flash-lite …). */
  family: string;
  /** Numeric version parts, e.g. [5, 6] for claude-sonnet-5-6. */
  version: readonly number[];
}

const CLAUDE_RE = /^claude-([a-z]+)-(\d{1,2})-(\d{1,2})$/;
const GPT_RE = /^gpt-(\d+(?:\.\d+)*)-([a-z]+(?:-[a-z]+)*)$/;
const GEMINI_RE = /^gemini-(\d+(?:\.\d+)*)-([a-z]+(?:-[a-z]+)*)$/;

function toVersion(text: string): number[] {
  return text.split('.').map((part) => Number(part));
}

/**
 * Parse a model id by its shape.
 *
 * Accepts `claude-<family>-<major>-<minor>`, `gpt-<version>-<family>` and
 * `gemini-<version>-<family>`. Anything else (dated ids, a Claude id with one
 * version part, local model names) is not a candidate.
 *
 * @param modelId - Model id / モデルID
 * @returns Parsed parts, or null when the shape does not match / 形が合わなければ null
 */
export function parseModelId(modelId: string | null | undefined): ParsedModelId | null {
  if (!modelId) return null;
  const id = modelId
    .trim()
    .toLowerCase()
    .replace(/^models\//, '')
    .replace(/^anthropic\./, '');
  const claude = CLAUDE_RE.exec(id);
  if (claude) {
    return {
      vendor: 'anthropic',
      family: claude[1],
      version: [Number(claude[2]), Number(claude[3])],
    };
  }
  const gpt = GPT_RE.exec(id);
  if (gpt) return { vendor: 'openai', family: gpt[2], version: toVersion(gpt[1]) };
  const gemini = GEMINI_RE.exec(id);
  if (gemini) return { vendor: 'google', family: gemini[2], version: toVersion(gemini[1]) };
  return null;
}

/**
 * Compare two versions numerically (5.10 is newer than 5.6; missing parts are 0).
 *
 * @param a - Version parts / バージョン
 * @param b - Version parts / バージョン
 * @returns Positive when a is newer, negative when older, 0 when equal / 新しければ正
 */
export function compareVersions(a: readonly number[], b: readonly number[]): number {
  const length = Math.max(a.length, b.length);
  for (let i = 0; i < length; i++) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/**
 * The newest `current` row of a vendor's family.
 *
 * @param entries - Rows to search / 検索対象の行
 * @param vendor - Vendor / 提供元
 * @param family - Family such as `sonnet` / 系統
 * @returns The newest row, or null when the family has none / 無ければ null
 */
export function latestOfFamily(
  entries: readonly ModelTierEntry[],
  vendor: ModelVendor,
  family: string,
): ModelTierEntry | null {
  let best: ModelTierEntry | null = null;
  let bestVersion: readonly number[] = [];
  for (const entry of entries) {
    if (entry.status !== 'current') continue;
    const parsed = parseModelId(entry.modelId);
    if (!parsed || parsed.vendor !== vendor || parsed.family !== family) continue;
    if (best === null || compareVersions(parsed.version, bestVersion) > 0) {
      best = entry;
      bestVersion = parsed.version;
    }
  }
  return best;
}
