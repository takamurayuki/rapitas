/**
 * model-discovery/new-model-planner
 *
 * Pure classification of discovered model ids against the effective tier
 * table: same-family newer version (switch), unknown family (notify only) or
 * ignore. Reads vendor, family and version off the id's shape only. Not
 * responsible for reading candidates or writing anything (new-model-discovery.ts).
 */
import { compareVersions, latestOfFamily, parseModelId } from '../model-tier-table/model-family';
import type { ModelTierEntry } from '../model-tier-table/tier-table-types';

/** A newer version of a family the table already has. */
export interface SwitchPlan {
  vendor: string;
  family: string;
  fromModelId: string;
  toModelId: string;
  /** The row the new row is copied from (the family's current newest). */
  from: ModelTierEntry;
}

/** What the daily run should do with a set of candidate ids. */
export interface ModelPlan {
  /** Ids whose shape is a usable model id, in canonical form. */
  candidates: string[];
  switches: SwitchPlan[];
  /** Candidates of a family the table does not have (notify only). */
  newFamilies: string[];
}

/**
 * Canonical form of a model id (case, surrounding space, platform prefixes).
 *
 * @param modelId - Raw id / 生のID
 * @returns Canonical id / 正規形
 */
export function canonicalModelId(modelId: string): string {
  return modelId
    .trim()
    .toLowerCase()
    .replace(/^models\//, '')
    .replace(/^anthropic\./, '');
}

/**
 * Classify candidate ids against the table rows.
 *
 * @param rawIds - Ids from executions and probes / 実行の記録とprobeのID
 * @param rows - Effective table rows / 有効な一覧の行
 * @returns Switches (newest per family), new families and the usable candidates / 分類結果
 */
export function planModelSwitches(
  rawIds: readonly string[],
  rows: readonly ModelTierEntry[],
): ModelPlan {
  const known = new Set(rows.map((r) => canonicalModelId(r.modelId)));
  const candidates: string[] = [];
  for (const raw of rawIds) {
    const id = canonicalModelId(raw);
    if (parseModelId(id) && !candidates.includes(id)) candidates.push(id);
  }

  const best = new Map<string, SwitchPlan & { version: readonly number[] }>();
  const newFamilies: string[] = [];
  for (const id of candidates) {
    if (known.has(id)) continue;
    const parsed = parseModelId(id);
    if (!parsed) continue;
    const latest = latestOfFamily(rows, parsed.vendor, parsed.family);
    if (!latest) {
      newFamilies.push(id);
      continue;
    }
    const latestParsed = parseModelId(latest.modelId);
    // A table row whose id has no parsable shape cannot be compared: leave it alone.
    if (!latestParsed || compareVersions(parsed.version, latestParsed.version) <= 0) continue;
    const key = `${parsed.vendor}:${parsed.family}`;
    const current = best.get(key);
    if (current && compareVersions(parsed.version, current.version) <= 0) continue;
    best.set(key, {
      vendor: parsed.vendor,
      family: parsed.family,
      fromModelId: latest.modelId,
      toModelId: id,
      from: latest,
      version: parsed.version,
    });
  }
  const switches = [...best.values()]
    .map(({ version: _version, ...plan }) => plan)
    .sort((a, b) => a.family.localeCompare(b.family));
  return { candidates, switches, newFamilies };
}
