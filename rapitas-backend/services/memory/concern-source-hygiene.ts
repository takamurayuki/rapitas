/**
 * concern-source-hygiene
 *
 * Keeps machine-filed concerns from piling up and shows which filing sources
 * turn into work. On 2026-12-05, 1,120 of 1,874 open concerns were deleted as
 * noise; almost all came from automatic sources and had sat untouched.
 * Not responsible for filing or deduplication (concern-backlog-service.ts).
 */
import { prisma } from '../../config/database';
import { createLogger } from '../../config/logger';

const log = createLogger('memory:concern-source-hygiene');

/** Days an automatically filed concern may stay open without being promoted. */
export const CONCERN_EXPIRY_DAYS = 14;

/**
 * Sources that are never expired: a person wrote them, or (vuln_scan) missing
 * one costs more than keeping it. Rows without a source tag are also kept,
 * because their origin is unknown.
 */
const NEVER_EXPIRE_SOURCES = new Set(['user', 'operator', 'supervisor', 'vuln_scan']);

const DAY_MS = 86_400_000;

function parseTags(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((t): t is string => typeof t === 'string') : [];
  } catch {
    return [];
  }
}

function sourceOf(tags: string[]): string | null {
  const tag = tags.find((t) => t.startsWith('source:'));
  return tag ? tag.slice('source:'.length) : null;
}

/**
 * Dismiss open, automatically filed concerns older than the expiry window,
 * tagging them `dismissed:expired` so the reason stays visible.
 *
 * @param nowMs - Current time in epoch ms / 現在時刻（epoch ms）
 * @returns How many concerns were dismissed / 却下した件数
 */
export async function expireStaleAutoConcerns(nowMs: number = Date.now()): Promise<number> {
  const stale = await prisma.knowledgeEntry.findMany({
    where: {
      sourceType: 'concern',
      forgettingStage: 'active',
      sourceId: 'open',
      createdAt: { lt: new Date(nowMs - CONCERN_EXPIRY_DAYS * DAY_MS) },
    },
    select: { id: true, tags: true },
  });

  let expired = 0;
  for (const row of stale) {
    const tags = parseTags(row.tags);
    const source = sourceOf(tags);
    if (source == null || NEVER_EXPIRE_SOURCES.has(source)) continue;
    await prisma.knowledgeEntry.update({
      where: { id: row.id },
      data: { sourceId: 'dismissed', tags: JSON.stringify([...tags, 'dismissed:expired']) },
    });
    expired++;
  }
  if (expired > 0) log.info({ expired }, 'Expired stale automatic concerns');
  return expired;
}

/** Outcome counts for one filing source. */
export interface ConcernSourceStat {
  /** The `source:` tag, or 'unknown' when the row has none. */
  source: string;
  total: number;
  open: number;
  taskCreated: number;
  dismissed: number;
  resolved: number;
  /** Share of filings that became a task or were resolved (0–1). */
  promotedRate: number;
}

/**
 * Count each filing source's concerns by outcome, so low-value sources can be
 * found from data. Includes forgotten rows, since a converted concern may age out.
 *
 * @returns One row per source, largest first / 出どころごとの集計（件数の多い順）
 */
export async function getConcernSourceStats(): Promise<ConcernSourceStat[]> {
  const rows = await prisma.knowledgeEntry.findMany({
    where: { sourceType: 'concern' },
    select: { tags: true, sourceId: true },
  });

  const bySource = new Map<string, ConcernSourceStat>();
  for (const row of rows) {
    const source = sourceOf(parseTags(row.tags)) ?? 'unknown';
    const stat = bySource.get(source) ?? {
      source,
      total: 0,
      open: 0,
      taskCreated: 0,
      dismissed: 0,
      resolved: 0,
      promotedRate: 0,
    };
    stat.total++;
    if (row.sourceId?.startsWith('task_')) stat.taskCreated++;
    else if (row.sourceId === 'dismissed') stat.dismissed++;
    else if (row.sourceId === 'resolved') stat.resolved++;
    else stat.open++;
    bySource.set(source, stat);
  }

  return [...bySource.values()]
    .map((s) => ({ ...s, promotedRate: s.total ? (s.taskCreated + s.resolved) / s.total : 0 }))
    .sort((a, b) => b.total - a.total || a.source.localeCompare(b.source));
}
