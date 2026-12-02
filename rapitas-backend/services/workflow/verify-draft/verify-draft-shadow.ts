/**
 * verify-draft-shadow
 *
 * Builds and appends the shadow-run record: one ndjson line per task holding
 * the with-draft and without-draft verdicts and whether they agree. It holds
 * no paths or log text and never throws into the caller.
 */
import { appendFile, mkdir, readFile, readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';

export type ShadowVerdict = 'pass' | 'fail';

/** One ndjson line. / 記録の1行 */
export interface ShadowRecord {
  v: 1;
  at: string;
  taskId: number;
  withDraft: ShadowVerdict;
  withoutDraft: ShadowVerdict;
  agree: boolean;
  reasonCodes: string[];
}

/**
 * Build a record from the two verdicts.
 *
 * @param input - Task id, verdicts and reason codes. / タスクID・両判定・理由コード
 * @param now - Timestamp source. / 時刻
 * @returns The record. / 記録
 */
export function buildShadowRecord(
  input: {
    taskId: number;
    withDraft: ShadowVerdict;
    withoutDraft: ShadowVerdict;
    reasonCodes: string[];
  },
  now: Date = new Date(),
): ShadowRecord {
  return {
    v: 1,
    at: now.toISOString(),
    taskId: input.taskId,
    withDraft: input.withDraft,
    withoutDraft: input.withoutDraft,
    agree: input.withDraft === input.withoutDraft,
    reasonCodes: input.reasonCodes,
  };
}

// 計画指定のリポジトリ内ログディレクトリ。cwd によって記録先を変えない。
export function logsDir(): string {
  return resolve(import.meta.dir, '../../../../rapitas-desktop/.data/logs');
}

function stamp(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/**
 * Append a record to the daily file.
 *
 * @param record - Record to write. / 書き込む記録
 * @param dir - Target directory (defaults to the logs dir). / 保存先
 * @param now - Used for the date in the file name. / ファイル名の日付
 * @returns true when written; false on any failure. / 書けたか
 */
export async function appendShadowRecord(
  record: ShadowRecord,
  dir: string = logsDir(),
  now: Date = new Date(),
): Promise<boolean> {
  try {
    await mkdir(dir, { recursive: true });
    await appendFile(
      join(dir, `verify-draft-shadow-${stamp(now)}.ndjson`),
      `${JSON.stringify(record)}\n`,
      'utf8',
    );
    return true;
  } catch {
    return false;
  }
}

// NOTE: 昇格基準。既存の運用方針（最小50件・一致98%）に合わせた定数で、環境変数で上書きさせない
// （上書きでゲートが無効化されるのを防ぐ）。余分差し戻し率は旧 pass かつ新 fail の割合。
export const PROMOTION_MIN_COUNT = 50;
export const PROMOTION_MIN_AGREE_RATE = 0.98;
export const PROMOTION_MAX_EXTRA_REJECT_RATE = 0.02;
const WINDOW_DAYS = 14;
// NOTE: 時計ずれの許容幅。これを超えて未来の at は改ざん・誤記として数えない。
const FUTURE_SKEW_MS = 5 * 60 * 1000;

/** Promotion statistics read from the shadow ndjson files. / 昇格統計 */
export interface PromotionStats {
  count: number;
  agreeRate: number;
  extraRejectRate: number;
  ready: boolean;
}

const NOT_READY: PromotionStats = { count: 0, agreeRate: 0, extraRejectRate: 0, ready: false };
const FILE_RE = /^verify-draft-shadow-(\d{4})-(\d{2})-(\d{2})\.ndjson$/;

function parseLine(line: string, from: number, to: number): ShadowRecord | null {
  try {
    const r = JSON.parse(line) as Partial<ShadowRecord>;
    const verdict = (v: unknown) => v === 'pass' || v === 'fail';
    if (
      r.v !== 1 ||
      typeof r.taskId !== 'number' ||
      typeof r.at !== 'string' ||
      !verdict(r.withDraft) ||
      !verdict(r.withoutDraft)
    ) {
      return null;
    }
    // 窓の判定は行の at 自身で行う（ファイル名の日付は読み込み対象を絞るだけ）。
    const t = Date.parse(r.at);
    if (!Number.isFinite(t) || t < from || t > to) return null;
    return r as ShadowRecord;
  } catch {
    return null;
  }
}

/**
 * Compute the promotion criteria from the last 14 days of records. Closed on
 * any read failure: unknown never counts as ready.
 *
 * @param now - Current time (injectable). / 現在時刻
 * @param dir - Directory holding the ndjson files. / 保存先
 * @returns Statistics with `ready` true only when every criterion holds. / 昇格統計
 */
export async function readPromotionStats(
  now: Date = new Date(),
  dir: string = logsDir(),
): Promise<PromotionStats> {
  // NOTE: 呼び出しごとに読み直す。キャッシュすると基準割れの記録を書いた後も古い ready:true が残る。
  try {
    let names: string[] = [];
    try {
      names = await readdir(dir);
    } catch (e) {
      // A missing directory means no records yet (count 0), not a read failure.
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }
    const since = now.getTime() - WINDOW_DAYS * 24 * 60 * 60 * 1000;
    const until = now.getTime() + FUTURE_SKEW_MS;
    const latest = new Map<number, ShadowRecord>();
    for (const name of names) {
      const m = FILE_RE.exec(name);
      if (!m) continue;
      // Day granularity: keep files whose day ends after the window start.
      if (new Date(+m[1], +m[2] - 1, +m[3] + 1).getTime() <= since) continue;
      const text = await readFile(join(dir, name), 'utf8');
      for (const line of text.split(/\r?\n/)) {
        const r = line.trim() ? parseLine(line, since, until) : null;
        if (!r) continue;
        const prev = latest.get(r.taskId);
        if (!prev || Date.parse(r.at) >= Date.parse(prev.at)) latest.set(r.taskId, r);
      }
    }
    const rows = [...latest.values()];
    const count = rows.length;
    const agree = rows.filter((r) => r.withDraft === r.withoutDraft).length;
    const extra = rows.filter((r) => r.withoutDraft === 'pass' && r.withDraft === 'fail').length;
    const agreeRate = count ? agree / count : 0;
    const extraRejectRate = count ? extra / count : 0;
    return {
      count,
      agreeRate,
      extraRejectRate,
      ready:
        count >= PROMOTION_MIN_COUNT &&
        agreeRate >= PROMOTION_MIN_AGREE_RATE &&
        extraRejectRate <= PROMOTION_MAX_EXTRA_REJECT_RATE,
    };
  } catch {
    return NOT_READY;
  }
}
