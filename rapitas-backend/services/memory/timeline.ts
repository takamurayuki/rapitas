/**
 * タイムラインイベント管理
 * メモリシステムのイベントログ基盤
 */
import { prisma } from '../../config/database';
import { createLogger } from '../../config/logger';
import type { TimelineEventType, ActorType, TimelineQueryOptions } from './types';

const log = createLogger('memory:timeline');

// NOTE: P1008 is a transient SQLite lock wait, so one more attempt saves the record.
// The timed-out write may still have committed, in which case the row is duplicated.
const MAX_P1008_RETRIES = 1;

/**
 * タイムラインイベントを追加
 *
 * @param event - Event to append. / 追加するイベント
 * @param client - Client to write with (defaults to the shared one). / 書き込み先
 * @returns Id of the new row. / 追加した行の ID
 * @throws When the write fails. / 書き込みに失敗した場合
 */
export async function appendEvent(
  event: {
    eventType: TimelineEventType;
    actorType?: ActorType;
    actorId?: string;
    payload?: Record<string, unknown>;
    correlationId?: string;
  },
  client: Pick<typeof prisma, 'timelineEvent'> = prisma,
): Promise<{ id: number }> {
  for (let retry = 0; ; retry++) {
    try {
      const created = await client.timelineEvent.create({
        data: {
          eventType: event.eventType,
          actorType: event.actorType ?? 'system',
          actorId: event.actorId,
          payload: JSON.stringify(event.payload ?? {}),
          correlationId: event.correlationId,
        },
      });
      log.debug({ eventType: event.eventType, id: created.id }, 'Timeline event appended');
      return { id: created.id };
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      if (retry >= MAX_P1008_RETRIES || code !== 'P1008') {
        log.error({ err: error, eventType: event.eventType }, 'Failed to append timeline event');
        throw error;
      }
      log.info({ eventType: event.eventType, code }, 'Timeline event write timed out, retrying');
    }
  }
}

/**
 * タイムラインイベントをクエリ
 */
/**
 * Delete every event of one type for one correlation id.
 *
 * Narrow on purpose: the two filters together identify a single subject's
 * records of a single kind, which is the only deletion the timeline needs.
 * A wider delete would make the log forgettable by accident.
 *
 * @param filter - Event type and correlation id, both required / 種別と相関ID（いずれも必須）
 * @returns How many rows were removed / 削除件数
 */
export async function deleteEvents(filter: {
  eventType: string;
  correlationId: string;
}): Promise<number> {
  const removed = await prisma.timelineEvent.deleteMany({
    where: { eventType: filter.eventType, correlationId: filter.correlationId },
  });
  return removed.count;
}

export async function queryEvents(options: TimelineQueryOptions = {}) {
  const { eventType, actorType, correlationId, since, until, limit = 50, offset = 0 } = options;

  const where: Record<string, unknown> = {};
  if (eventType) where.eventType = eventType;
  if (actorType) where.actorType = actorType;
  if (correlationId) where.correlationId = correlationId;
  if (since || until) {
    where.createdAt = {
      ...(since ? { gte: since } : {}),
      ...(until ? { lte: until } : {}),
    };
  }

  const [events, total] = await Promise.all([
    prisma.timelineEvent.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: limit,
      skip: offset,
    }),
    prisma.timelineEvent.count({ where }),
  ]);

  return {
    events: events.map((e) => ({
      ...e,
      payload: JSON.parse(e.payload),
    })),
    total,
    limit,
    offset,
  };
}
