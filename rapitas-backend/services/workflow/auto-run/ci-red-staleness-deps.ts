/**
 * ci-red-staleness-deps
 *
 * The DB, gh and cycle-log access of ci-red-staleness. NOT responsible for any
 * judgement about the concern or the run.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createLogger } from '../../../config/logger';

const log = createLogger('auto-run:ci-red-staleness');

/** Lookups and writes of this check; injectable for tests. */
export interface CiRedDeps {
  readTheme: (
    themeId: number,
  ) => Promise<{ name: string | null; workingDirectory: string | null } | null>;
  gh: (
    cwd: string,
    args: string[],
    limits: { timeout: number; maxBuffer: number },
  ) => Promise<string>;
  /** contentHash of the stored concern: the dedupKey it was filed under. */
  readDedupHash: (concernId: number) => Promise<string | null>;
  getStatus: (concernId: number) => Promise<string | null>;
  markResolved: (concernId: number) => Promise<unknown>;
  /** False when the concern was no longer open, so nothing was written. */
  writeBody: (concernId: number, content: string, location?: string) => Promise<boolean>;
  record: (themeId: number, concernId: number, msg: string) => void;
}

// Lazy imports: the promoter's tests mock config/database and the backlog service partially.
export const defaultDeps: CiRedDeps = {
  readTheme: async (themeId) => {
    const { prisma } = await import('../../../config/database');
    return prisma.theme.findUnique({
      where: { id: themeId },
      select: { name: true, workingDirectory: true },
    });
  },
  gh: async (cwd, args, limits) => {
    const { ghPath } = await import('../auto-merge-checks');
    // ghPath() is quoted for shell use; execFile takes the bare path and no shell.
    const { stdout } = await promisify(execFile)(ghPath().replace(/"/g, ''), args, {
      cwd,
      encoding: 'utf8',
      windowsHide: true,
      ...limits,
    });
    return stdout;
  },
  readDedupHash: async (concernId) => {
    const { prisma } = await import('../../../config/database');
    const row = await prisma.knowledgeEntry.findUnique({
      where: { id: concernId },
      select: { contentHash: true },
    });
    return row?.contentHash ?? null;
  },
  getStatus: async (concernId) => {
    const { getConcern } = await import('../../memory/concern-backlog-service');
    return (await getConcern(concernId))?.status ?? null;
  },
  markResolved: async (concernId) => {
    const { markConcernResolved } = await import('../../memory/concern-backlog-service');
    return markConcernResolved(concernId, true);
  },
  writeBody: async (concernId, content, location) => {
    const { prisma } = await import('../../../config/database');
    let tags: string | undefined;
    if (location) {
      const row = await prisma.knowledgeEntry.findUnique({
        where: { id: concernId },
        select: { tags: true },
      });
      const kept = (JSON.parse(row?.tags || '[]') as string[]).filter((t) => !t.startsWith('loc:'));
      tags = JSON.stringify([...kept, `loc:${location}`]);
    }
    // contentHash stays: it derives from the dedupKey, not from the body.
    const { count } = await prisma.knowledgeEntry.updateMany({
      where: { id: concernId, sourceId: 'open' },
      data: { content, ...(tags ? { tags } : {}) },
    });
    return count > 0;
  },
  record: (themeId, concernId, msg) => {
    void import('../../observability')
      .then(({ logCycleEvent }) =>
        logCycleEvent('backlog.concern_stale_resolved', {
          theme: themeId,
          kind: 'concern',
          concernId,
          msg,
        }),
      )
      .catch((err) => log.warn({ err, concernId }, '[ci-red] cycle event failed'));
  },
};
