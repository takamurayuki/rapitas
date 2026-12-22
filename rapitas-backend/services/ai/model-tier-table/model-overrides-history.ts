/**
 * model-tier-table/model-overrides-history
 *
 * Appends one line per model switch to `model-overrides-history.ndjson` so
 * before/after comparisons can be cut at the switch time. Not responsible for
 * deciding when a switch happens.
 */
import { appendFileSync, mkdirSync } from 'fs';
import { join } from 'path';
import { getModelOverridesDir } from './model-overrides-store';

/** File name of the switch history inside the data directory. */
export const MODEL_OVERRIDES_HISTORY_FILE = 'model-overrides-history.ndjson';

/** One recorded switch. */
export interface ModelOverrideHistoryEntry {
  /** ISO 8601 time of the switch. */
  at: string;
  fromModelId: string;
  toModelId: string;
  /** Role (or `table`) the switch applied to. */
  role: string;
}

/**
 * Append one switch to the history file (a single appendFileSync call per line).
 *
 * @param entry - The switch; `at` defaults to now / 切り替えの内容（at は既定で現在時刻）
 * @returns The line that was written / 書いた行
 */
export function appendModelOverrideHistory(
  entry: Omit<ModelOverrideHistoryEntry, 'at'> & { at?: string },
): ModelOverrideHistoryEntry {
  const line: ModelOverrideHistoryEntry = {
    at: entry.at ?? new Date().toISOString(),
    fromModelId: entry.fromModelId,
    toModelId: entry.toModelId,
    role: entry.role,
  };
  const dir = getModelOverridesDir();
  mkdirSync(dir, { recursive: true });
  appendFileSync(join(dir, MODEL_OVERRIDES_HISTORY_FILE), `${JSON.stringify(line)}\n`, 'utf8');
  return line;
}
