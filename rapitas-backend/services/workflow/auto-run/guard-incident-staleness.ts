/**
 * guard-incident-staleness
 *
 * Decides whether a concern filed from a pre-execution hook denial is too old to
 * promote, and closes it instead. NOT responsible for filing those concerns
 * (guard-incident-filer.ts) or for manual concern-to-task conversion.
 */
import { createLogger } from '../../../config/logger';

const log = createLogger('auto-run:guard-incident-staleness');

/**
 * Age at which a guard-incident concern stops being promoted.
 *
 * NOTE: Measured 2026-12-21 over the last 60 days (7 tasks filed from denials):
 * those promoted within 0-4 days all completed with a real fix; the 3 promoted
 * after 23-24 days were all cancelled as unnecessary (the origin task was done
 * and the guidance already covered the same shape).
 */
export const GUARD_INCIDENT_MAX_AGE_DAYS = 7;

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_AGE_MS = GUARD_INCIDENT_MAX_AGE_DAYS * DAY_MS;

/** The part of a concern this check reads. */
export interface AgedConcern {
  id: number;
  source?: string | null;
  createdAt: Date | string | number | null | undefined;
}

/** Writes this check performs; injectable for tests. */
export interface GuardIncidentDeps {
  now: () => number;
  markResolved: (concernId: number) => Promise<unknown>;
  record: (themeId: number, concernId: number, reason: string) => void;
}

// Lazy imports: the promoter's tests mock concern-backlog-service as a whole.
const defaultDeps: GuardIncidentDeps = {
  now: () => Date.now(),
  markResolved: async (concernId) => {
    const { markConcernResolved } = await import('../../memory/concern-backlog-service');
    return markConcernResolved(concernId, true);
  },
  record: (themeId, concernId, reason) => {
    void import('../../observability')
      .then(({ logCycleEvent }) =>
        logCycleEvent('backlog.concern_stale_resolved', {
          theme: themeId,
          kind: 'concern',
          concernId,
          msg: reason,
        }),
      )
      .catch((err) => log.warn({ err, concernId }, '[guard-incident] cycle event failed'));
  },
};

/**
 * Close a guard-incident concern that is 7 days or older instead of promoting it.
 *
 * Fails OPEN: an unreadable createdAt, a future one, or a failed write returns
 * false and the caller promotes as before.
 *
 * @param themeId - Theme the concern belongs to. / 対象テーマID
 * @param concern - The concern about to be promoted. / 起票しようとしている懸念
 * @param deps - Test overrides. / テスト用差し替え
 * @returns true when it was closed. / 閉じたら true
 */
export async function retireStaleGuardIncident(
  themeId: number,
  concern: AgedConcern,
  deps: Partial<GuardIncidentDeps> = {},
): Promise<boolean> {
  if (concern.source !== 'guard-incident') return false;
  const d: GuardIncidentDeps = { ...defaultDeps, ...deps };
  const created = concern.createdAt ? new Date(concern.createdAt).getTime() : NaN;
  if (!Number.isFinite(created)) return false;
  const ageMs = d.now() - created;
  if (ageMs < MAX_AGE_MS) return false;
  const days = Math.floor(ageMs / DAY_MS);
  try {
    const changed = await d.markResolved(concern.id);
    // NOTE: markConcernResolved returns false when the concern is no longer open (already a task or
    // dismissed); promoting it again would duplicate work, so skip without recording a closure.
    if (changed === false) return true;
  } catch (err) {
    log.warn({ err, concernId: concern.id }, '[guard-incident] could not close — promoting');
    return false;
  }
  const reason = `古い拒否の懸念（登録から ${days} 日）`;
  d.record(themeId, concern.id, reason);
  log.info({ themeId, concernId: concern.id, days }, `[guard-incident] ${reason} — closed`);
  return true;
}
