/**
 * model-tier-table/model-overrides-history
 *
 * Appends one line per model switch to `model-overrides-history.ndjson` so
 * before/after comparisons can be cut at the switch time. Not responsible for
 * deciding when a switch happens.
 */
import {
  appendFileSync,
  closeSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
} from 'fs';
import { join } from 'path';
import { getModelOverridesDir } from './model-overrides-store';
import { assertModelOverridesWritable } from './model-overrides-write-guard';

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
  /**
   * `intent`: written before the change was attempted; `done`: written only after it really
   * happened. Absent on rows from before states existed: those never count as either.
   */
  state?: 'intent' | 'done';
}

/** Whether the file has content that does not end in a newline (a torn append). */
function endsWithoutNewline(file: string): boolean {
  let fd: number;
  try {
    fd = openSync(file, 'r');
  } catch {
    return false; // no file yet
  }
  try {
    const { size } = fstatSync(fd);
    if (size === 0) return false;
    const last = Buffer.alloc(1);
    readSync(fd, last, 0, 1, size - 1);
    return last[0] !== 0x0a;
  } finally {
    closeSync(fd);
  }
}

/**
 * Append one switch to the history file (a single appendFileSync call per line).
 *
 * @param entry - The switch; `at` defaults to now / 切り替えの内容（at は既定で現在時刻）
 * @returns The line that was written / 書いた行
 * @throws {Error} When a working copy targets the production data directory / 作業用コピーから本番へ書くとき
 */
export function appendModelOverrideHistory(
  entry: Omit<ModelOverrideHistoryEntry, 'at'> & { at?: string },
): ModelOverrideHistoryEntry {
  const line: ModelOverrideHistoryEntry = {
    at: entry.at ?? new Date().toISOString(),
    fromModelId: entry.fromModelId,
    toModelId: entry.toModelId,
    role: entry.role,
    ...(entry.state ? { state: entry.state } : {}),
  };
  const dir = getModelOverridesDir();
  assertModelOverridesWritable(dir, import.meta.dir);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, MODEL_OVERRIDES_HISTORY_FILE);
  // Leading newline only after a torn earlier append (no trailing newline), so it cannot swallow this line.
  appendFileSync(file, `${endsWithoutNewline(file) ? '\n' : ''}${JSON.stringify(line)}\n`, 'utf8');
  return line;
}

/**
 * Read every recorded switch, oldest first. A missing file is an empty history
 * and a line that is not a valid entry is skipped (the file is append-only text).
 *
 * @returns Recorded switches / 記録された切り替え
 */
export function readModelOverrideHistory(): ModelOverrideHistoryEntry[] {
  let text: string;
  try {
    text = readFileSync(join(getModelOverridesDir(), MODEL_OVERRIDES_HISTORY_FILE), 'utf8');
  } catch {
    return [];
  }
  const out: ModelOverrideHistoryEntry[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const v = JSON.parse(line) as Partial<ModelOverrideHistoryEntry>;
      if ([v.at, v.fromModelId, v.toModelId, v.role].every((f) => typeof f === 'string')) {
        const state = v.state === 'intent' || v.state === 'done' ? v.state : undefined;
        out.push({ ...(v as ModelOverrideHistoryEntry), state });
      }
    } catch {
      // torn or hand-edited line: skip it, the rest of the history is still usable
    }
  }
  return out;
}
