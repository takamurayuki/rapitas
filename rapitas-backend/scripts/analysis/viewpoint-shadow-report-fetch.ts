/**
 * Viewpoint Shadow Report Fetch
 *
 * Reads `viewpoint_shadow` records (and production review ids) of one task from
 * the running backend's `GET /memory/timeline`. Read-only; never writes.
 * A partial read always throws: it must never be reported as fewer rounds.
 */
import type { FetchLike } from './implementer-token-usage-fetch';
import {
  VIEWPOINT_RESERVATION_ACTOR,
  VIEWPOINT_SHADOW_EVENT,
  type ViewpointShadowRecord,
} from '../../services/agents/verification/viewpoint-shadow/viewpoint-shadow-types';

const PAGE = 200;
const OUTCOMES = ['complete', 'incomplete', 'failed', 'skipped'];

/** A stored record plus the id of the timeline event that holds it. */
export type StoredShadowRecord = ViewpointShadowRecord & { eventId: number };

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** Read every event of one type for the task, paging until `total` is reached. */
async function fetchEvents(
  baseUrl: string,
  taskId: number,
  eventType: string,
  fetchFn: FetchLike,
): Promise<Array<Record<string, unknown>>> {
  const events: Array<Record<string, unknown>> = [];
  const seenIds = new Set<number>();
  for (;;) {
    const url = `${baseUrl}/memory/timeline?eventType=${eventType}&correlationId=task-${taskId}&limit=${PAGE}&offset=${events.length}`;
    // NOTE: Only the path is reported — a body may carry prompts or diffs.
    const path = new URL(url).pathname;
    const response = await fetchFn(url);
    if (!response.ok) throw new Error(`GET ${path} failed with HTTP ${response.status}`);
    const body = await response.json();
    if (!isObject(body) || !Array.isArray(body.events) || typeof body.total !== 'number') {
      throw new Error(`GET ${path}: unexpected response shape`);
    }
    const page = body.events.filter(isObject);
    if (page.length !== body.events.length) throw new Error(`GET ${path}: event is not an object`);
    for (const event of page) {
      // Newest-first paging shifts when a row is written mid-read; a repeat means the read is unreliable.
      if (typeof event.id === 'number') {
        if (seenIds.has(event.id)) throw new Error(`${eventType}: list changed while reading`);
        seenIds.add(event.id);
      }
    }
    events.push(...page);
    if (events.length >= body.total) return events;
    if (page.length === 0) throw new Error(`${eventType}: read ${events.length} of ${body.total}`);
  }
}

/** One seat row: the report reads verdict, target, severity, summary and evidence of it. */
function isRowShape(row: unknown): boolean {
  return (
    isObject(row) &&
    (row.verdict === 'ok' || row.verdict === 'issue') &&
    typeof row.target === 'string' &&
    typeof row.summary === 'string' &&
    typeof row.evidence === 'string' &&
    (row.severity === null || typeof row.severity === 'string')
  );
}

function isRecordShape(p: Record<string, unknown>): boolean {
  return (
    typeof p.taskId === 'number' &&
    typeof p.reviewedAt === 'string' &&
    typeof p.diffFingerprint === 'string' &&
    typeof p.seat === 'string' &&
    typeof p.outcome === 'string' &&
    OUTCOMES.includes(p.outcome) &&
    Array.isArray(p.rows) &&
    p.rows.every(isRowShape) &&
    Array.isArray(p.productionFindings) &&
    p.productionFindings.every(isObject)
  );
}

/**
 * Read the seat and skipped records of one task.
 *
 * @param baseUrl - Backend origin / バックエンドの起点
 * @param taskId - Task id / タスク番号
 * @param fetchFn - GET implementation / 取得関数
 * @returns Valid records and the count of rows that could not be read / 記録と読めなかった件数
 * @throws {Error} When a request fails or the read is incomplete / 取得が不完全な場合
 */
export async function fetchShadowRecords(baseUrl: string, taskId: number, fetchFn: FetchLike) {
  const events = await fetchEvents(baseUrl, taskId, VIEWPOINT_SHADOW_EVENT, fetchFn);
  const records: StoredShadowRecord[] = [];
  let unreadable = 0;
  for (const event of events) {
    const payload = event.payload;
    // Daily-cap reservation rows share the event type and are not records.
    if (event.actorId === VIEWPOINT_RESERVATION_ACTOR) continue;
    if (isObject(payload) && payload.kind === 'reservation') continue;
    if (isObject(payload) && typeof payload.taskId === 'number' && payload.taskId !== taskId)
      continue;
    if (!isObject(payload) || !isRecordShape(payload)) {
      unreadable++;
      continue;
    }
    records.push({
      ...(payload as unknown as ViewpointShadowRecord),
      eventId: typeof event.id === 'number' ? event.id : 0,
    });
  }
  return { records, unreadable };
}

/**
 * Map each diff fingerprint to the id of the production review record.
 * A failure here is a note, not an error: the table is still worth printing.
 *
 * @param baseUrl - Backend origin / バックエンドの起点
 * @param taskId - Task id / タスク番号
 * @param fetchFn - GET implementation / 取得関数
 * @returns Fingerprint to event id, and a note when the lookup failed / 対応と失敗時の注記
 */
export async function fetchJuryRunIds(baseUrl: string, taskId: number, fetchFn: FetchLike) {
  const byFingerprint = new Map<string, number>();
  try {
    const events = await fetchEvents(baseUrl, taskId, 'adversarial_review', fetchFn);
    const ambiguous = new Set<string>();
    for (const event of events) {
      const p = event.payload;
      if (!isObject(p) || p.taskId !== taskId) continue;
      if (typeof p.diffFingerprint !== 'string' || p.diffFingerprint === '') continue;
      if (typeof event.id !== 'number') continue;
      if (byFingerprint.has(p.diffFingerprint)) ambiguous.add(p.diffFingerprint);
      byFingerprint.set(p.diffFingerprint, event.id);
    }
    // Which review a round belongs to is unknown when one diff was reviewed twice: show null, not a guess.
    for (const fingerprint of ambiguous) byFingerprint.delete(fingerprint);
    if (ambiguous.size > 0) {
      return {
        byFingerprint,
        note: `juryRunId: 同じ指紋の再審査が ${ambiguous.size} 件あり、対応づけなかった`,
      };
    }
    return { byFingerprint, note: null as string | null };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return {
      byFingerprint: new Map<string, number>(),
      note: `juryRunId の突き合わせに失敗: ${reason}`,
    };
  }
}
