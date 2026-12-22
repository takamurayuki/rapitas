/**
 * origin-resolved-staleness
 *
 * Closes an out-of-criteria finding, instead of promoting it, when the lines it
 * cited are gone from the head the origin task was merged at. NOT responsible
 * for findings fixed outside the cited lines (a missing test, say): those
 * promote as before.
 */
import { createLogger } from '../../../config/logger';
import { matchesCitation, parseCitationTag } from '../../memory/concern-review-snapshot';
import type { PullRequestRef } from '../implementation-summary/pull-request-source';
import type { MergedHead } from './origin-pr-head';

const log = createLogger('auto-run:origin-resolved-staleness');

/** The part of a concern this check reads. */
export interface OriginConcern {
  id: number;
  source?: string | null;
  originTaskId?: number | null;
  createdAt: Date | string | number | null | undefined;
}

/** Lookups and writes of this check; injectable for tests. */
export interface OriginResolvedDeps {
  readTags: (concernId: number) => Promise<string[]>;
  writeTags: (concernId: number, tags: string[]) => Promise<unknown>;
  findPullRequest: (taskId: number) => Promise<PullRequestRef | null>;
  readHead: (pr: PullRequestRef & { repo: string }) => Promise<MergedHead | null>;
  readFile: (repo: string, path: string, sha: string) => Promise<string>;
  markResolved: (concernId: number) => Promise<unknown>;
  record: (themeId: number, concernId: number, msg: string) => void;
}

// Lazy imports: the promoter's tests mock config/database and the backlog service partially.
const defaultDeps: OriginResolvedDeps = {
  readTags: async (concernId) => {
    const { prisma } = await import('../../../config/database');
    const row = await prisma.knowledgeEntry.findUnique({
      where: { id: concernId },
      select: { tags: true },
    });
    return JSON.parse(row?.tags || '[]') as string[];
  },
  writeTags: async (concernId, tags) => {
    const { prisma } = await import('../../../config/database');
    return prisma.knowledgeEntry.update({
      where: { id: concernId },
      data: { tags: JSON.stringify(tags) },
    });
  },
  findPullRequest: async (taskId) => {
    const { prisma } = await import('../../../config/database');
    const { findTaskPullRequest } = await import('../implementation-summary/pull-request-source');
    return findTaskPullRequest(taskId, prisma);
  },
  readHead: async (pr) => (await import('./origin-pr-head')).readMergedHead(pr),
  readFile: async (repo, path, sha) =>
    (await import('./origin-pr-head')).readFileAtRef(repo, path, sha),
  markResolved: async (concernId) => {
    const { markConcernResolved } = await import('../../memory/concern-backlog-service');
    return markConcernResolved(concernId, true);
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
      .catch((err) => log.warn({ err, concernId }, '[origin-resolved] cycle event failed'));
  },
};

/** The merged PR and head that no longer hold the cited lines, or null when undecided. */
async function findResolution(
  concern: OriginConcern & { originTaskId: number },
  d: OriginResolvedDeps,
): Promise<{ prNumber: number; sha: string } | null> {
  const tag = (await d.readTags(concern.id)).find((t) => parseCitationTag(t) !== null);
  const cite = tag ? parseCitationTag(tag) : null;
  if (!tag || !cite) return null;
  const pr = await d.findPullRequest(concern.originTaskId);
  if (!pr?.repo || pr.state !== 'merged') return null;
  const head = await d.readHead({ ...pr, repo: pr.repo });
  if (!head) return null;
  // A PR merged before the finding never held the reviewed lines: their absence proves nothing.
  const created = concern.createdAt ? new Date(concern.createdAt).getTime() : NaN;
  if (!(head.mergedAt.getTime() > created)) return null;
  const content = await d.readFile(pr.repo, cite.path, head.sha);
  return matchesCitation(tag, content) === false ? { prNumber: pr.number, sha: head.sha } : null;
}

/**
 * Close a finding the origin task has already fixed, instead of promoting it.
 *
 * Fails OPEN: a missing record, a failed read or a failed write returns false
 * and the caller promotes as before.
 *
 * @param themeId - Theme the concern belongs to. / 対象テーマID
 * @param concern - The concern about to be promoted. / 起票しようとしている懸念
 * @param deps - Test overrides. / テスト用差し替え
 * @returns true when it must not be promoted. / 起票してはいけないなら true
 */
export async function retireConcernIfResolvedByOrigin(
  themeId: number,
  concern: OriginConcern,
  deps: Partial<OriginResolvedDeps> = {},
): Promise<boolean> {
  const { originTaskId } = concern;
  if (concern.source !== 'adversarial_review_out_of_criteria' || originTaskId == null) return false;
  const d: OriginResolvedDeps = { ...defaultDeps, ...deps };
  let found: { prNumber: number; sha: string } | null;
  try {
    found = await findResolution({ ...concern, originTaskId }, d);
    if (!found) return false;
    // NOTE: false means the concern is no longer open (already a task or dismissed);
    // promoting it again would duplicate work, so skip without recording a closure.
    if ((await d.markResolved(concern.id)) === false) return true;
  } catch (err) {
    log.warn({ err, concernId: concern.id }, '[origin-resolved] check failed — promoting');
    return false;
  }
  const { prNumber, sha } = found;
  try {
    const tags = await d.readTags(concern.id);
    await d.writeTags(concern.id, [
      ...tags,
      `resolved-by:origin-task:${originTaskId}:pr:${prNumber}:${sha}`,
    ]);
  } catch (err) {
    log.warn({ err, concernId: concern.id }, '[origin-resolved] could not record the reason tag');
  }
  const msg = `元のタスク #${originTaskId} で解消（PR #${prNumber} に引用行が無い）`;
  d.record(themeId, concern.id, msg);
  log.info({ themeId, concernId: concern.id, prNumber, sha }, `[origin-resolved] ${msg}`);
  return true;
}
