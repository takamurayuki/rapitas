/**
 * Rapi delegation routes
 *
 * `GET /supervision/delegation`: which question kinds ラピ answers under
 * delegation, their state, the baseline they were enabled on and the bad
 * outcomes of the current activation (task 1746), and why questions of the last
 * 7 days were left to a person (task 2292). Reads only: a kind is
 * enabled by the start-up setting, never through HTTP, so there is no write
 * route here on purpose. Loading this module also registers the answer entry
 * the delegation pass applies answers through (services cannot import routes).
 */
import { Elysia } from 'elysia';
import { createLogger } from '../../config/logger';
import { registerDelegatedAnswerEntry } from '../../services/supervision/delegation/delegation-apply';
import type { DemotionReadDb } from '../../services/supervision/delegation/delegation-demotion';
import type { DelegationStateValue } from '../../services/supervision/delegation/delegation-policy';
import type { DelegationSkipReadDb } from '../../services/supervision/delegation/delegation-skip-record';

const log = createLogger('routes:rapi-delegation');

// Loaded on demand so the route table does not pull in the answer stack.
registerDelegatedAnswerEntry(async (params) =>
  (
    await import('../workflow/handlers/workflow-handlers-resume-dispatch')
  ).applyQuestionAnswerByKind(params),
);

/** One kind in the overview. */
export interface DelegationKindView {
  category: string;
  state: DelegationStateValue | 'none' | 'unreadable';
  activationId: string | null;
  baselineBad: number | null;
  /** Bad outcomes among the newest settled delegated answers; null when not active or unreadable. */
  recentBad: number | null;
  reason: string | null;
  at: string | null;
}

/** The overview the route returns. */
export interface DelegationOverview {
  enabled: string[];
  kinds: DelegationKindView[];
  /** Questions stopped in the last 7 days, by the last reason ラピ left them; null when unreadable. */
  skippedByReason: Record<string, number> | null;
}

/** Production reader; loaded on demand so the route table does not pull in the services. */
async function readOverview(): Promise<DelegationOverview> {
  const { prisma } = await import('../../config/database');
  const policy = await import('../../services/supervision/delegation/delegation-policy');
  const demotion = await import('../../services/supervision/delegation/delegation-demotion');
  const db = prisma as unknown as Parameters<typeof policy.readLatestStates>[0];
  const latest = await policy.readLatestStates(db);
  const kinds: DelegationKindView[] = [];
  for (const category of policy.DELEGATION_KINDS) {
    const stored = latest.get(category);
    const s = stored?.state;
    let recentBad: number | null = null;
    if (s?.state === 'active') {
      try {
        const answers = await demotion.readDelegatedAnswers(
          prisma as unknown as DemotionReadDb,
          category,
          s,
          new Date(),
        );
        recentBad = demotion.evaluateDemotion(s, answers).bad;
      } catch (err) {
        log.warn({ err, category }, 'delegated outcomes could not be read');
      }
    }
    kinds.push({
      category,
      state: stored === null ? 'unreadable' : (s?.state ?? 'none'),
      activationId: s?.activationId ?? null,
      baselineBad: s?.baseline?.bad ?? null,
      recentBad,
      reason: s?.reason ?? null,
      at: s?.at ?? null,
    });
  }
  let skippedByReason: Record<string, number> | null = null;
  try {
    const skips = await import('../../services/supervision/delegation/delegation-skip-record');
    skippedByReason = await skips.readSkippedByReason(
      prisma as unknown as DelegationSkipReadDb,
      new Date(),
    );
  } catch (err) {
    log.warn({ err }, 'delegation skip reasons could not be read');
  }
  return { enabled: policy.readEnabledKinds(), kinds, skippedByReason };
}

/**
 * Builds the read-only route around an overview reader.
 *
 * @param read - Returns the current overview / 現在の委任の状態を返す関数
 * @returns The Elysia plugin / ルート
 */
export function createRapiDelegationRoutes(read: () => Promise<DelegationOverview> = readOverview) {
  return new Elysia({ prefix: '/supervision' }).get('/delegation', async () => ({
    success: true,
    ...(await read()),
  }));
}

export const rapiDelegationRoutes = createRapiDelegationRoutes();

export default rapiDelegationRoutes;
