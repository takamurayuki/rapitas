/**
 * intent-shadow-records
 *
 * Stores the intent shadow run as one ndjson line per call and aggregates it.
 * Holds labels, timings, model names and skip reasons only — never the
 * utterance, the model's reason text or an exception message.
 */
import { appendFile, mkdir, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { createLogger } from '../../../config/logger';
import { logsDir } from '../../workflow/verify-draft/verify-draft-shadow';

const log = createLogger('intent-shadow-records');

/** Why a call produced no comparison. */
export const INTENT_SHADOW_SKIP_REASONS = [
  'baseline_not_cli',
  'unavailable',
  'no_model',
  'timeout',
  'http_error',
  'unparseable',
  'error',
] as const;

export type IntentShadowSkipReason = (typeof INTENT_SHADOW_SKIP_REASONS)[number];

interface RecordBase {
  v: 1;
  /** When the primary answer arrived, for matching against the audit row. */
  at: string;
  primaryLabel: string;
  primaryMs: number;
  shadowMs: number;
}

/** One ndjson line. / 記録の1行 */
export type IntentShadowRecord =
  | (RecordBase & { status: 'compared'; model: string; shadowLabel: string })
  | (RecordBase & { status: 'skipped'; reason: IntentShadowSkipReason; model: string | null });

type SkipCounts = Record<IntentShadowSkipReason, number>;

interface Latency {
  avg: number;
  max: number;
}

/** Numbers for one local model (null = skipped before a model was chosen). */
export interface IntentShadowModelStats {
  model: string | null;
  total: number;
  compared: number;
  matched: number;
  /** matched / compared; skipped calls are not in the denominator. */
  agreementRate: number | null;
  skipped: number;
  skippedByReason: SkipCounts;
  unparseable: number;
  latencyMs: { primary: Latency; shadow: Latency } | null;
}

/** All-time numbers. No overall rate: it would mix models. */
export interface IntentShadowStats {
  total: number;
  compared: number;
  skipped: number;
  skippedByReason: SkipCounts;
  unparseable: number;
  invalidLines: number;
  firstAt: string | null;
  lastAt: string | null;
  byModel: IntentShadowModelStats[];
}

const FILE_RE = /^intent-shadow-\d{4}-\d{2}-\d{2}\.ndjson$/;
let dirOverride: string | undefined;

/** @returns The directory holding the records. / 保存先 */
export function intentShadowDir(): string {
  return dirOverride ?? logsDir();
}

/**
 * Point the records somewhere else (tests only).
 *
 * @param dir - Directory, or omit to restore the default. / 保存先、省略で既定に戻す
 */
export function setIntentShadowDir(dir?: string): void {
  dirOverride = dir;
}

/**
 * Append one record to the day's file.
 *
 * @param record - Record to write. / 書き込む記録
 * @returns true when written; false on any failure. / 書けたか
 */
export async function appendIntentShadowRecord(record: IntentShadowRecord): Promise<boolean> {
  try {
    const dir = intentShadowDir();
    const d = new Date(record.at);
    const p = (n: number) => String(n).padStart(2, '0');
    const day = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
    await mkdir(dir, { recursive: true });
    // One call per line: concurrent shadow runs interleave whole lines only.
    await appendFile(
      join(dir, `intent-shadow-${day}.ndjson`),
      `${JSON.stringify(record)}\n`,
      'utf8',
    );
    return true;
  } catch {
    log.warn({ status: record.status }, 'intent shadow record could not be written');
    return false;
  }
}

function parseLine(line: string): IntentShadowRecord | null {
  try {
    const r = JSON.parse(line) as Record<string, unknown> | null;
    if (
      !r ||
      r.v !== 1 ||
      typeof r.at !== 'string' ||
      !Number.isFinite(Date.parse(r.at)) ||
      typeof r.primaryLabel !== 'string' ||
      !Number.isFinite(r.primaryMs) ||
      !Number.isFinite(r.shadowMs)
    ) {
      return null;
    }
    const compared =
      r.status === 'compared' && typeof r.model === 'string' && typeof r.shadowLabel === 'string';
    const skipped =
      r.status === 'skipped' &&
      (r.model === null || typeof r.model === 'string') &&
      (INTENT_SHADOW_SKIP_REASONS as readonly unknown[]).includes(r.reason);
    return compared || skipped ? (r as unknown as IntentShadowRecord) : null;
  } catch {
    return null;
  }
}

function countSkips(records: IntentShadowRecord[]): SkipCounts {
  const counts = Object.fromEntries(INTENT_SHADOW_SKIP_REASONS.map((r) => [r, 0])) as SkipCounts;
  for (const r of records) if (r.status === 'skipped') counts[r.reason] += 1;
  return counts;
}

function latency(values: number[]): Latency {
  const sum = values.reduce((a, b) => a + b, 0);
  // Not Math.max(...values): an all-time array can exceed the argument limit.
  return { avg: Math.round(sum / values.length), max: values.reduce((a, b) => Math.max(a, b)) };
}

function modelStats(model: string | null, records: IntentShadowRecord[]): IntentShadowModelStats {
  const compared = records.flatMap((r) => (r.status === 'compared' ? [r] : []));
  const matched = compared.filter((r) => r.primaryLabel === r.shadowLabel).length;
  const skippedByReason = countSkips(records);
  return {
    model,
    total: records.length,
    compared: compared.length,
    matched,
    agreementRate: compared.length ? matched / compared.length : null,
    skipped: records.length - compared.length,
    skippedByReason,
    unparseable: skippedByReason.unparseable,
    latencyMs: compared.length
      ? {
          primary: latency(compared.map((r) => r.primaryMs)),
          shadow: latency(compared.map((r) => r.shadowMs)),
        }
      : null,
  };
}

/**
 * Aggregate every record on disk.
 *
 * @returns Counts, per-model agreement and latencies. / 件数とモデル別の一致率・所要時間
 * @throws {Error} When the records exist but cannot be read — never reported as zero. / 読み取り失敗
 */
export async function readIntentShadowStats(): Promise<IntentShadowStats> {
  const dir = intentShadowDir();
  let names: string[] = [];
  try {
    names = await readdir(dir);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
  const records: IntentShadowRecord[] = [];
  let invalidLines = 0;
  for (const name of names) {
    if (!FILE_RE.test(name)) continue;
    const text = await readFile(join(dir, name), 'utf8');
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const record = parseLine(line);
      if (record) records.push(record);
      else invalidLines += 1;
    }
  }
  const groups = new Map<string | null, IntentShadowRecord[]>();
  for (const r of records) {
    const group = groups.get(r.model);
    if (group) group.push(r);
    else groups.set(r.model, [r]);
  }
  const times = records.map((r) => r.at).sort((a, b) => Date.parse(a) - Date.parse(b));
  const compared = records.filter((r) => r.status === 'compared').length;
  const skippedByReason = countSkips(records);
  return {
    total: records.length,
    compared,
    skipped: records.length - compared,
    skippedByReason,
    unparseable: skippedByReason.unparseable,
    invalidLines,
    firstAt: times[0] ?? null,
    lastAt: times[times.length - 1] ?? null,
    byModel: [...groups]
      .map(([model, rows]) => modelStats(model, rows))
      .sort((a, b) => String(a.model).localeCompare(String(b.model))),
  };
}
