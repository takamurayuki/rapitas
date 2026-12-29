/**
 * concern-no-change
 *
 * Writes a "no change needed" outcome back to the concern backlog: closes the
 * origin concern of a finished task and its repeats, and closes open concerns
 * that repeat one already closed that way before they are promoted. A repeat is
 * a near-duplicate text or an identical `cite:` tag.
 * Does not judge whether a task needed a change (the completion cause does).
 *
 * NOTE: Kept out of concern-backlog-service: many tests mock that module, and a
 * new export there would break each of them.
 */
import { createLogger } from '../../config/logger';
import type { PrismaClient } from '../../generated/prisma-postgres';
import { isNearDuplicate, CONCERN_NEARDUP_JACCARD } from './theme-saturation';

const log = createLogger('memory:concern-no-change');

/** Tag on every row closed this way: which task showed no change was needed. */
const TASK_TAG = 'no-change-task:';
/** Tag on the origin row only: keeps the task attributable once sourceId changes. */
const ORIGIN_TAG = 'no-change-origin:';
/**
 * Rows filed by the CI watch. Their text is a template, so reds of different
 * workflows look alike, and each one was filed from a run that is failing now:
 * an earlier "no change needed" says nothing about it. Repeats are already
 * stopped by the theme + workflow + job key at filing.
 */
const CI_RED_TAG = 'source:ci_watch';
/** Digest of the cited lines, built by concern-review-snapshot. */
const CITE_TAG = 'cite:';
/** Rows per read; every page is read, so nothing is left outside the check. */
const PAGE_SIZE = 600;

const ROW_SELECT = {
  id: true,
  title: true,
  content: true,
  tags: true,
  themeId: true,
  sourceId: true,
} as const;

type Db = Pick<PrismaClient, 'knowledgeEntry'>;
type Row = { id: number; tags: string; sourceId: string | null };
type MatchRow = { title: string; content: string; tags: string };

const pending = new Set<Promise<void>>();

/**
 * Announce a completion that is about to close concerns; promotion waits for it.
 *
 * @returns Release function; call it once the closure ended (in `finally`). / 解放関数
 */
export function beginNoChangeClosure(): () => void {
  let release = () => {};
  const closure = new Promise<void>((resolve) => {
    release = () => {
      pending.delete(closure);
      resolve();
    };
  });
  pending.add(closure);
  return release;
}

const tagsOf = (row: Pick<Row, 'tags'>): string[] => JSON.parse(row.tags || '[]') as string[];
const taskTagOf = (row: Row) => tagsOf(row).find((t) => t.startsWith(TASK_TAG));

const citesOf = (row: MatchRow) => tagsOf(row).filter((t) => t.startsWith(CITE_TAG));

/**
 * One review can report the same lines twice in different words, which text
 * similarity misses; the citation tag is compared as an exact string.
 */
function isRepeat(row: MatchRow, reference: MatchRow): boolean {
  const cited = citesOf(reference);
  if (citesOf(row).some((t) => cited.includes(t))) return true;
  const candidate = { title: row.title, detail: row.content };
  return isNearDuplicate(candidate, reference, CONCERN_NEARDUP_JACCARD);
}

/** Resolve a row with its reason tags, only if nobody changed it since it was read. */
async function resolveRow(db: Db, row: Row, added: string[]): Promise<boolean> {
  const kept = tagsOf(row).filter((t) => !t.startsWith(TASK_TAG) && !t.startsWith(ORIGIN_TAG));
  const { count } = await db.knowledgeEntry.updateMany({
    where: { id: row.id, sourceId: row.sourceId, tags: row.tags },
    data: { sourceId: 'resolved', tags: JSON.stringify([...kept, ...added]) },
  });
  return count === 1;
}

/**
 * Every matching row, paged by id. A capped read would leave duplicates outside
 * it open, and the promoter (which orders differently) could still pick them.
 */
async function readAll(
  db: Db,
  where: NonNullable<Parameters<Db['knowledgeEntry']['findMany']>[0]>['where'],
) {
  const fetchPage = (after: number) =>
    db.knowledgeEntry.findMany({
      where: { AND: [where ?? {}, { id: { gt: after } }] },
      select: ROW_SELECT,
      orderBy: { id: 'asc' },
      take: PAGE_SIZE,
    });
  let page = await fetchPage(0);
  const rows = [...page];
  while (page.length === PAGE_SIZE) {
    page = await fetchPage(page[page.length - 1].id);
    rows.push(...page);
  }
  return rows;
}

/** Open concerns of a theme that similarity may close: not reopened by a person, not a CI red. */
async function openCandidates(db: Db, themeId: number) {
  const rows = await readAll(db, {
    sourceType: 'concern',
    sourceId: 'open',
    forgettingStage: 'active',
    themeId,
  });
  // A reopened row keeps its tag: the person's decision outranks this check.
  return rows.filter((row) => !taskTagOf(row) && !tagsOf(row).includes(CI_RED_TAG));
}

/**
 * Close the origin concern of a task that needed no change, and the open
 * concerns of the same theme that repeat it (near-duplicate text or identical
 * `cite:` tag). Never throws: the completion stands.
 *
 * @param db - Prisma client. / Prismaクライアント
 * @param taskId - Task completed as "no change needed". / 変更なしで完了したタスク
 */
export async function closeConcernsForNoChangeTask(db: Db, taskId: number): Promise<void> {
  try {
    const origins = await db.knowledgeEntry.findMany({
      where: { sourceType: 'concern', sourceId: `task_${taskId}` },
      select: ROW_SELECT,
    });
    for (const origin of origins) {
      const reason = `${TASK_TAG}${taskId}`;
      if (!(await resolveRow(db, origin, [reason, `${ORIGIN_TAG}${taskId}`]))) continue;
      const closedIds = [origin.id];
      if (origin.themeId != null) {
        for (const row of await openCandidates(db, origin.themeId)) {
          if (!isRepeat(row, origin)) continue;
          if (await resolveRow(db, row, [reason])) closedIds.push(row.id);
        }
      }
      log.info({ taskId, concernIds: closedIds }, '[concern-no-change] Closed concerns');
    }
  } catch (err) {
    log.warn({ err, taskId }, '[concern-no-change] Could not close concerns');
  }
}

/**
 * Before promotion: close the theme's open concerns that repeat one already
 * closed as "no change needed" (near-duplicate text or identical `cite:` tag).
 * Never throws: promotion proceeds on failure.
 *
 * @param db - Prisma client. / Prismaクライアント
 * @param themeId - Theme about to promote. / 起票しようとしているテーマ
 */
export async function retireNoChangeDuplicates(db: Db, themeId: number): Promise<void> {
  await Promise.all(pending);
  try {
    const references = await readAll(db, {
      sourceType: 'concern',
      sourceId: 'resolved',
      themeId,
      tags: { contains: `"${TASK_TAG}` },
    });
    if (references.length === 0) return;
    for (const row of await openCandidates(db, themeId)) {
      const match = references.find((ref) => isRepeat(row, ref));
      const reason = match && taskTagOf(match);
      if (reason && (await resolveRow(db, row, [reason]))) {
        log.info(
          { themeId, concernId: row.id, matchedId: match.id, reason },
          '[concern-no-change] Repeats a concern that needed no change — closed, not promoted',
        );
      }
    }
  } catch (err) {
    log.warn({ err, themeId }, '[concern-no-change] Duplicate check failed — promoting as before');
  }
}
