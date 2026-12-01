/**
 * review-viewpoints/viewpoint-store
 *
 * Reads rejections, writes viewpoint findings and injections to TimelineEvent
 * (no schema change) and reads them back (task 1586). All writes are serialised
 * in this process and keyed, so re-running adds nothing.
 */
import { prisma } from '../../../config/database';
import { appendEvent, queryEvents } from '../../memory/timeline';
import type { TimelineEventType } from '../../memory/types';
import { listJudgmentMisses } from '../../workflow/self-verify-miss/miss-summary';
import {
  LEARNED_PREFIX,
  LOOKBACK_DAYS,
  MISS_SETTLE_MS,
  VIEWPOINT_INJECTED_EVENT,
  VIEWPOINT_OBSERVED_EVENT,
  fixedViewpointType,
  type ViewpointInjection,
  type ViewpointObservation,
} from './viewpoint-catalog';
import { classifyViewpoint, type LearnedSeed } from './viewpoint-classify';
import { VIEWPOINT_CAUSES, extractDrafts, type FindingDraft } from './viewpoint-sources';

const PAGE = 500;
const MAX_MISSES = 2000;
const LEARNED_FIX = '指摘された内容を直し、同じ観点のテストを足す';

let chain: Promise<unknown> = Promise.resolve();

/**
 * Run one check-then-write at a time within this process.
 *
 * @param fn - Work to serialise / 直列化する処理
 * @returns Its result / 結果
 */
export function withViewpointLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = chain.then(fn);
  chain = run.catch(() => undefined);
  return run;
}

const since = (now: Date) => new Date(now.getTime() - LOOKBACK_DAYS * 86_400_000);

async function readEvents(eventType: TimelineEventType, from: Date): Promise<unknown[]> {
  const out: unknown[] = [];
  for (let offset = 0; ; offset += PAGE) {
    const page = await queryEvents({ eventType, since: from, limit: PAGE, offset });
    out.push(...page.events.map((e) => e.payload));
    if (page.events.length < PAGE || out.length >= page.total) return out;
  }
}

/**
 * Findings of the lookback window, one per key, oldest first.
 *
 * @param now - Current time / 現在時刻
 * @returns Observations / 指摘の記録
 */
export async function readObservations(now: Date): Promise<ViewpointObservation[]> {
  const from = since(now);
  const byKey = new Map<string, ViewpointObservation>();
  for (const p of (await readEvents(VIEWPOINT_OBSERVED_EVENT, from)) as ViewpointObservation[]) {
    if (new Date(p.occurredAt) >= from) byKey.set(p.key, p);
  }
  return [...byKey.values()].sort((a, b) => a.occurredAt.localeCompare(b.occurredAt));
}

/**
 * Injections of the lookback window, the earliest per task and type.
 *
 * @param now - Current time / 現在時刻
 * @returns Injections / 注入の記録
 */
export async function readInjections(now: Date): Promise<ViewpointInjection[]> {
  const first = new Map<string, ViewpointInjection>();
  for (const p of (await readEvents(
    VIEWPOINT_INJECTED_EVENT,
    since(now),
  )) as ViewpointInjection[]) {
    const key = `${p.taskId}|${p.typeId}`;
    const prior = first.get(key);
    if (!prior || p.injectedAt < prior.injectedAt) first.set(key, p);
  }
  return [...first.values()];
}

function fixOf(typeId: string, draft: FindingDraft): string {
  const parts = [fixedViewpointType(typeId)?.fix ?? LEARNED_FIX];
  if (draft.repro) parts.push(`再現: ${draft.repro}`);
  if (draft.examples.length > 0) parts.push(`反例: ${draft.examples.join('; ')}`);
  return parts.join(' / ').slice(0, 600);
}

/**
 * Record every not-yet-recorded finding of the window.
 *
 * @param now - Current time / 現在時刻
 * @returns How many findings were added / 追加件数
 * @throws When a read or write fails; the next run adds the rest / 読み書きの失敗
 */
export function ingestViewpoints(now: Date): Promise<number> {
  return withViewpointLock(async () => {
    const from = since(now);
    // Transitions first, misses second: a miss is written before its
    // transition, so every transition read here has its miss visible.
    const rows = await prisma.workflowTransition.findMany({
      where: {
        cause: { in: VIEWPOINT_CAUSES },
        createdAt: { gte: new Date(from.getTime() - MISS_SETTLE_MS) },
      },
      select: { id: true, taskId: true, cause: true, metadata: true, createdAt: true },
      orderBy: { createdAt: 'asc' },
    });
    const misses = await listJudgmentMisses({ since: from, limit: MAX_MISSES });
    const existing = await readObservations(now);
    const known = new Set(existing.map((o) => o.key));
    const seeds = new Map<string, LearnedSeed>();
    for (const o of existing) {
      if (o.typeId.startsWith(LEARNED_PREFIX) && !seeds.has(o.typeId)) seeds.set(o.typeId, o);
    }
    let added = 0;
    for (const draft of extractDrafts(rows, misses, now)) {
      if (known.has(draft.key) || draft.occurredAt < from) continue;
      const kind = classifyViewpoint(draft, [...seeds.values()]);
      if (!kind) continue;
      const observation: ViewpointObservation = {
        key: draft.key,
        typeId: kind.typeId,
        taskId: draft.taskId,
        source: draft.source,
        text: draft.text,
        fix: fixOf(kind.typeId, draft),
        files: draft.files,
        bounceKind: kind.bounceKind,
        reasonKey: draft.reasonKey,
        selfVerifyMiss: draft.selfVerifyMiss,
        occurredAt: draft.occurredAt.toISOString(),
      };
      await appendEvent({
        eventType: VIEWPOINT_OBSERVED_EVENT,
        actorType: 'system',
        correlationId: `review-viewpoint-${draft.taskId}`,
        payload: { ...observation },
      });
      known.add(draft.key);
      added++;
      if (kind.typeId.startsWith(LEARNED_PREFIX) && !seeds.has(kind.typeId)) {
        seeds.set(kind.typeId, observation);
      }
    }
    return added;
  });
}

/**
 * Note which viewpoints a task was shown; a type already noted is not repeated.
 *
 * @param taskId - Task / タスクID
 * @param typeIds - Types shown / 示した型
 * @param now - Current time / 現在時刻
 */
export function recordInjections(
  taskId: number,
  typeIds: readonly string[],
  now: Date,
): Promise<void> {
  return withViewpointLock(async () => {
    const correlationId = `review-viewpoint-inject-${taskId}`;
    const prior = await queryEvents({
      correlationId,
      eventType: VIEWPOINT_INJECTED_EVENT,
      limit: PAGE,
    });
    const seen = new Set(prior.events.map((e) => (e.payload as { typeId?: string }).typeId));
    for (const typeId of typeIds) {
      if (seen.has(typeId)) continue;
      await appendEvent({
        eventType: VIEWPOINT_INJECTED_EVENT,
        actorType: 'system',
        correlationId,
        payload: { taskId, typeId, injectedAt: now.toISOString() },
      });
    }
  });
}
