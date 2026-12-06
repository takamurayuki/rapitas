/**
 * light-seat-ledger
 *
 * The record of the light jury seats: shadow comparisons with the current
 * seats, the calls saved once the light seats decide, the criteria that allow
 * the switch, and which reviews are still sampled afterwards. Not responsible
 * for asking seats or choosing the route (light-seat-run.ts).
 *
 * NOTE: Records carry verdicts, counts and model ids only — never diff text or
 * file names.
 */
import { createHash } from 'node:crypto';
import { createLogger } from '../../../../config/logger';
import { appendEvent } from '../../../memory/timeline';
import type {
  TierProblem,
  TierProblemKind,
} from '../../../workflow/verifier-tier-relief/relief-ledger';
import type { PanelVerdict } from '../adversarial-diff-review-verdict';
import type { ReviewDiffClassification } from './review-diff-kind';

const log = createLogger('verification:light-seat');

export const LIGHT_SHADOW_EVENT = 'light_seat_shadow';
export const LIGHT_SAVED_EVENT = 'light_seat_saved';
/** Judged shadow rows needed before the light seats may decide (owner decision). */
export const LIGHT_MIN_SAMPLES = 50;
/** Share of judged rows on which both juries must agree (owner decision). */
export const LIGHT_MIN_AGREEMENT = 0.98;
/** Only the newest judged rows count, so a later drift is not diluted away. */
export const LIGHT_WINDOW = 100;
/** After the switch, one review in this many still runs the current seats. */
export const LIGHT_SAMPLE_EVERY = 5;
/** Shadow rows read per page; every page is read (readShadowRows). */
const PAGE_SIZE = 1000;

/** One shadow comparison as the caller reports it. */
export interface LightShadowEntry {
  taskId: number;
  diffFingerprint: string | null;
  /** Identity of the light reviewer pair; records of another pair never count. */
  seatKey: string;
  /** When the current jury answered — problems are compared against this. */
  reviewedAt: string;
  heavyVerdict: PanelVerdict;
  lightVerdict: PanelVerdict;
  kinds: ReviewDiffClassification['kinds'];
  sampled: boolean;
}

/** A stored comparison; `match` is null when it cannot be judged. */
export type LightShadowRow = LightShadowEntry & { match: boolean | null };

/** The comparison so far for one light reviewer pair. */
export interface LightSeatSummary {
  matched: number;
  mismatched: number;
  unknown: number;
  agreement: number | null;
  lightPassed: number;
  lightBounced: number;
  heavyPassed: number;
  heavyBounced: number;
  lightByKind: Partial<Record<TierProblemKind, number>>;
  heavyByKind: Partial<Record<TierProblemKind, number>>;
  satisfied: boolean;
}

/** One review the light seats decided. */
export interface LightSavedEntry {
  taskId: number;
  savedCalls: number;
  diffFingerprint: string | null;
  seatKey: string;
  replacedModels: string[];
  lightModels: string[];
  kinds: ReviewDiffClassification['kinds'];
  summary: LightSeatSummary;
}

function matchOf(heavy: PanelVerdict, light: PanelVerdict): boolean | null {
  if (heavy === 'unknown' || (light !== 'pass' && light !== 'fail')) return null;
  return heavy === light;
}

function count(
  byKind: Partial<Record<TierProblemKind, number>>,
  kinds: Set<TierProblemKind>,
): number {
  for (const k of kinds) byKind[k] = (byKind[k] ?? 0) + 1;
  return kinds.size > 0 ? 1 : 0;
}

/**
 * Aggregate shadow rows and the problems found afterwards. Pure.
 *
 * A diff reviewed twice counts once (the earliest record). A row the current
 * seats failed and the light seats passed is a bounce the light seats alone
 * would have missed, so it counts against the light side even before any
 * transition records it.
 *
 * @param rows - Stored comparisons, any order / 記録された比較
 * @param problems - Problems on those tasks / 後で見つかった問題
 * @param seatKey - Light reviewer pair to judge / 対象の席の組
 * @returns Counts, rates and whether the switch criteria hold / 集計と基準判定
 */
export function aggregateLightLedger(
  rows: readonly LightShadowRow[],
  problems: readonly TierProblem[],
  seatKey: string,
): LightSeatSummary {
  const time = (r: LightShadowRow) => Date.parse(r.reviewedAt);
  const first = new Map<string, LightShadowRow>();
  for (const r of [...rows].sort((a, b) => time(a) - time(b))) {
    const key = `${r.taskId}:${r.diffFingerprint}`;
    if (r.seatKey === seatKey && !first.has(key)) first.set(key, r);
  }
  const all = [...first.values()];
  const judged = all.filter((r) => r.match !== null).slice(-LIGHT_WINDOW);
  const summary: LightSeatSummary = {
    matched: judged.filter((r) => r.match).length,
    mismatched: judged.filter((r) => !r.match).length,
    unknown: all.filter((r) => r.match === null).length,
    agreement: null,
    lightPassed: 0,
    lightBounced: 0,
    heavyPassed: 0,
    heavyBounced: 0,
    lightByKind: {},
    heavyByKind: {},
    satisfied: false,
  };
  for (const r of judged) {
    const later = new Set(
      problems.filter((p) => p.taskId === r.taskId && p.at.getTime() > time(r)).map((p) => p.kind),
    );
    if (r.heavyVerdict === 'pass') {
      summary.heavyPassed += 1;
      summary.heavyBounced += count(summary.heavyByKind, later);
    }
    if (r.lightVerdict === 'pass') {
      const kinds = new Set(later);
      if (r.heavyVerdict === 'fail') kinds.add('jury');
      summary.lightPassed += 1;
      summary.lightBounced += count(summary.lightByKind, kinds);
    }
  }
  if (judged.length > 0) summary.agreement = summary.matched / judged.length;
  summary.satisfied =
    judged.length >= LIGHT_MIN_SAMPLES &&
    (summary.agreement ?? 0) >= LIGHT_MIN_AGREEMENT &&
    summary.lightPassed > 0 &&
    summary.heavyPassed > 0 &&
    summary.lightBounced / summary.lightPassed <= summary.heavyBounced / summary.heavyPassed;
  return summary;
}

function parseRow(raw: string): LightShadowRow | null {
  try {
    const v = JSON.parse(raw) as Partial<LightShadowRow> | null;
    const valid =
      typeof v?.taskId === 'number' &&
      typeof v.seatKey === 'string' &&
      typeof v.reviewedAt === 'string';
    return valid ? (v as LightShadowRow) : null;
  } catch {
    return null;
  }
}

/**
 * Every stored comparison, page by page.
 *
 * NOTE: A newest-N cap cut before the de-duplication: an old mismatch fell out
 * and a later agreeing review of the same diff took its place, turning unmet
 * criteria into met ones. A partial read therefore throws.
 */
async function readShadowRows(): Promise<LightShadowRow[]> {
  const { prisma } = await import('../../../../config/database');
  const rows: LightShadowRow[] = [];
  let afterId = 0;
  for (;;) {
    const page = await prisma.timelineEvent.findMany({
      where: { eventType: LIGHT_SHADOW_EVENT, id: { gt: afterId } },
      orderBy: { id: 'asc' },
      take: PAGE_SIZE,
      select: { id: true, payload: true },
    });
    for (const event of page) {
      const row = parseRow(event.payload);
      if (row) rows.push(row);
    }
    if (page.length < PAGE_SIZE) return rows;
    const lastId = page[page.length - 1]?.id;
    if (typeof lastId !== 'number' || lastId <= afterId) {
      throw new Error('light seat ledger: cannot read past a full page');
    }
    afterId = lastId;
  }
}

/**
 * Read the stored comparisons and judge one light reviewer pair.
 *
 * @param seatKey - Light reviewer pair / 対象の席の組
 * @param extra - A row not yet stored, to include / これから保存する行
 * @returns The summary / 集計
 * @throws {Error} When the records or the problems cannot be read / 読み取り失敗
 */
export async function loadLightSeatLedger(
  seatKey: string,
  extra?: LightShadowRow,
): Promise<LightSeatSummary> {
  const rows = await readShadowRows();
  if (extra) rows.push(extra);
  const taskIds = [...new Set(rows.filter((r) => r.seatKey === seatKey).map((r) => r.taskId))];
  const { loadProblems } = await import('../../../workflow/verifier-tier-relief/relief-ledger');
  const problems = taskIds.length > 0 ? await loadProblems(taskIds, new Date()) : [];
  return aggregateLightLedger(rows, problems, seatKey);
}

async function append(
  eventType: typeof LIGHT_SHADOW_EVENT | typeof LIGHT_SAVED_EVENT,
  taskId: number,
  payload: Record<string, unknown>,
): Promise<void> {
  try {
    await appendEvent({
      eventType,
      actorType: 'system',
      payload,
      correlationId: `task-${taskId}`,
    });
  } catch (err) {
    log.warn({ err, taskId, eventType }, '[light-seat] record not written');
  }
}

/**
 * Record one shadow comparison with the summary including it. Never throws.
 *
 * @param entry - Both verdicts of one review / 両方の判定
 */
export async function recordLightShadow(entry: LightShadowEntry): Promise<void> {
  const row: LightShadowRow = { ...entry, match: matchOf(entry.heavyVerdict, entry.lightVerdict) };
  // The row is worth keeping even when the summary cannot be computed.
  const summary = await loadLightSeatLedger(row.seatKey, row).catch((err) => {
    log.warn({ err, taskId: row.taskId }, '[light-seat] summary unreadable');
    return null;
  });
  await append(LIGHT_SHADOW_EVENT, row.taskId, { ...row, summary });
}

/**
 * Record the calls one light-decided review saved. Never throws.
 *
 * @param entry - Task, count and the seats involved / タスクと省いた回数
 */
export async function recordLightSaved(entry: LightSavedEntry): Promise<void> {
  await append(LIGHT_SAVED_EVENT, entry.taskId, { ...entry });
}

/**
 * Whether a review is still run on the current seats after the switch.
 * Derived from the inputs, not random, so a re-run decides the same way.
 *
 * @param taskId - Task under review / 対象タスク
 * @param diffFingerprint - Identity of the reviewed diff / 差分の指紋
 * @returns True for one review in LIGHT_SAMPLE_EVERY / 抜き取り対象なら true
 */
export function isSampledReview(taskId: number, diffFingerprint: string): boolean {
  const hash = createHash('sha256').update(`${taskId}:${diffFingerprint}`).digest();
  return hash[0] % LIGHT_SAMPLE_EVERY === 0;
}
