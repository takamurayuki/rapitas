/**
 * CycleLogReader
 *
 * Reads selected events back out of the daily cycle log (NDJSON). The hold
 * "an open auto-PR still changes these files" exists only there — nothing in
 * the database records it — so the status answers need this to name the PR
 * and the files.
 *
 * Not responsible for writing the log (`services/observability/cycle-event-logger.ts`).
 */
import { createReadStream } from 'node:fs';
import { access } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { getCycleLogFilePath } from '../../observability/cycle-event-logger';
import type { CycleEvent } from './status-source';

/** Local YYYY-MM-DD, the same stamp the logger names its files with. */
function stampOf(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(
    d.getDate(),
  ).padStart(2, '0')}`;
}

/**
 * The cycle-log files that can hold events since `since`, oldest first.
 *
 * @param since - Earliest instant wanted / 対象の開始時刻
 * @param now - Current time / 現在時刻
 * @returns File paths, one per local day / 日ごとのファイルパス
 */
export function cycleLogPathsSince(since: Date, now: Date): string[] {
  const out: string[] = [];
  const day = new Date(since.getFullYear(), since.getMonth(), since.getDate());
  // Bounded: a status answer looks back days, not months.
  for (let i = 0; i < 8 && day.getTime() <= now.getTime(); i++) {
    out.push(getCycleLogFilePath(stampOf(day)));
    day.setDate(day.getDate() + 1);
  }
  return out;
}

/**
 * Parse one NDJSON line, keeping it only when it is a wanted event in range.
 *
 * @param line - One log line / 1行
 * @param since - Earliest instant kept / 開始時刻
 * @param evts - Event names kept / 対象のイベント名
 * @returns The event, or null / イベント（対象外は null）
 */
export function parseCycleLine(
  line: string,
  since: Date,
  evts: ReadonlySet<string>,
): CycleEvent | null {
  if (!line.trim()) return null;
  try {
    const parsed: unknown = JSON.parse(line);
    if (!parsed || typeof parsed !== 'object') return null;
    const ev = parsed as CycleEvent;
    if (typeof ev.evt !== 'string' || !evts.has(ev.evt) || typeof ev.t !== 'string') return null;
    const at = Date.parse(ev.t);
    if (Number.isNaN(at) || at < since.getTime()) return null;
    return ev;
  } catch {
    return null;
  }
}

/**
 * Read the wanted events from the given files.
 *
 * A missing file is a day with nothing logged, not a failure. Any other
 * read error returns null, so the caller can say it could not check instead
 * of saying there was no hold.
 *
 * @param paths - Files to read, oldest first / 読むファイル
 * @param since - Earliest instant kept / 開始時刻
 * @param evts - Event names kept / 対象のイベント名
 * @returns Events in file order, or null when a file could not be read / イベント一覧（読めなければ null）
 */
export async function readCycleEventsFrom(
  paths: readonly string[],
  since: Date,
  evts: readonly string[],
): Promise<CycleEvent[] | null> {
  const wanted = new Set(evts);
  const out: CycleEvent[] = [];
  try {
    for (const path of paths) {
      try {
        await access(path);
      } catch {
        continue;
      }
      const lines = createInterface({ input: createReadStream(path, 'utf8'), crlfDelay: Infinity });
      for await (const line of lines) {
        // Cheap pre-filter: most lines are not the task.* events wanted here.
        if (!line.includes('"evt":"task.')) continue;
        const ev = parseCycleLine(line, since, wanted);
        if (ev) out.push(ev);
      }
    }
    return out;
  } catch {
    return null;
  }
}
