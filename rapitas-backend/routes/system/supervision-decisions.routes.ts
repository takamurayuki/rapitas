/**
 * Supervision decisions routes
 *
 * `GET /supervision/decisions`: the human-decision inbox in one list. Reads
 * only; excluding tasks from auto-run is done by the inbox's own sync, never by
 * this request. The reader is injectable so the route can be tested without a database.
 */
import { Elysia } from 'elysia';
import { getDecisionList } from '../../services/supervision/decision-inbox-service';
import type { DecisionList } from '../../services/supervision/decision-inbox-types';

/**
 * Builds the routes around a list reader.
 *
 * @param read - Returns the current inbox / 現在の受付箱を返す関数
 * @returns The Elysia plugin / ルート
 */
export function createSupervisionDecisionsRoutes(read: () => Promise<DecisionList>) {
  return new Elysia({ prefix: '/supervision' }).get('/decisions', async () => {
    const list = await read();
    return { success: true, ...list };
  });
}

export const supervisionDecisionsRoutes = createSupervisionDecisionsRoutes(getDecisionList);

export default supervisionDecisionsRoutes;
