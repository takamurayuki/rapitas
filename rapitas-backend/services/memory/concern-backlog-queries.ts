/**
 * concern-backlog-queries
 *
 * Read side of the concern backlog: row mapping, list/get/stats queries and the
 * shared helpers (id guard, select shape) the write side reuses.
 * Does not file, mutate or convert concerns — see concern-backlog-submit.ts and
 * concern-backlog-mutations.ts. Public API is re-exported by concern-backlog-service.ts.
 */
import { prisma } from '../../config/database';
import { normalizeConcernType, normalizeConcernSeverity } from './concern-backlog-types';
import type {
  ConcernType,
  ConcernSeverity,
  ConcernStatus,
  LinkedIssueRef,
  ConcernEntry,
} from './concern-backlog-types';

/**
 * True when a concern id is safe to bind into a Prisma `where: { id }` clause.
 * Callers (route params, GitHub sync payloads) may pass out-of-range floats;
 * Prisma throws PrismaClientValidationError before this reaches SQLite when
 * the value doesn't fit a 64-bit signed integer, so this must be checked
 * before any `knowledgeEntry` query runs. / concernId が Prisma に渡して安全か
 *
 * @param concernId - Candidate concern id / 判定対象の懸念ID
 * @returns True when safe to query with / クエリに使って安全なら true
 */
export function isValidConcernId(concernId: number): boolean {
  return Number.isSafeInteger(concernId) && concernId > 0;
}

interface ConcernRow {
  id: number;
  title: string;
  content: string;
  category: string;
  tags: string;
  sourceId: string | null;
  themeId: number | null;
  taskId: number | null;
  createdAt: Date;
}

/** Maps a KnowledgeEntry row to a ConcernEntry. */
export function toConcernEntry(entry: ConcernRow): ConcernEntry {
  const parsedTags = JSON.parse(entry.tags || '[]') as string[];
  const severityTag = parsedTags.find((t) => t.startsWith('severity:'));
  const locTag = parsedTags.find((t) => t.startsWith('loc:'));
  const sourceTag = parsedTags.find((t) => t.startsWith('source:'));
  const sourceId = entry.sourceId ?? 'open';
  const taskMatch = sourceId.match(/^task_(\d+)$/);
  const status: ConcernStatus = taskMatch
    ? 'task_created'
    : sourceId === 'dismissed'
      ? 'dismissed'
      : sourceId === 'resolved'
        ? 'resolved'
        : 'open';
  return {
    id: entry.id,
    title: entry.title,
    detail: entry.content,
    type: normalizeConcernType(entry.category),
    severity: normalizeConcernSeverity(severityTag?.slice('severity:'.length)),
    location: locTag ? locTag.slice('loc:'.length) : null,
    status,
    // Pre-source rows can't be attributed after the fact — 'unknown', not 'agent'.
    source: sourceTag ? sourceTag.slice('source:'.length) : 'unknown',
    originTaskId: entry.taskId,
    createdTaskId: taskMatch ? parseInt(taskMatch[1]) : null,
    themeId: entry.themeId,
    createdAt: entry.createdAt,
  };
}

export const CONCERN_SELECT = {
  id: true,
  title: true,
  content: true,
  category: true,
  tags: true,
  sourceId: true,
  themeId: true,
  taskId: true,
  createdAt: true,
} as const;

/**
 * Looks up the GitHub issues linked to the given concern ids and returns a
 * map keyed by concern id, so concern lists can show a publish badge.
 *
 * @param concernIds - Concern ids to resolve links for / 対象の懸念ID
 * @returns Map of concernId → linked issue / 懸念ID→リンクIssue のマップ
 */
async function fetchLinkedIssues(concernIds: number[]): Promise<Map<number, LinkedIssueRef>> {
  const map = new Map<number, LinkedIssueRef>();
  if (concernIds.length === 0) return map;
  const issues = await prisma.gitHubIssue.findMany({
    where: { linkedConcernId: { in: concernIds } },
    select: { id: true, issueNumber: true, url: true, state: true, linkedConcernId: true },
  });
  for (const issue of issues) {
    if (issue.linkedConcernId == null) continue;
    map.set(issue.linkedConcernId, {
      id: issue.id,
      issueNumber: issue.issueNumber,
      url: issue.url,
      state: issue.state,
    });
  }
  return map;
}

/**
 * Lists concerns with optional filtering and pagination.
 *
 * @param options - Filters (status/type/theme) + pagination / フィルタ・ページング
 * @returns Concerns and total count / 懸念リストと総数
 */
export async function listConcerns(options: {
  status?: ConcernStatus | 'all';
  type?: ConcernType;
  severity?: ConcernSeverity;
  source?: string;
  themeId?: number;
  limit?: number;
  offset?: number;
}): Promise<{ concerns: ConcernEntry[]; total: number }> {
  const { status = 'open', type, severity, source, themeId, limit = 20, offset = 0 } = options;

  const where: Record<string, unknown> = { sourceType: 'concern', forgettingStage: 'active' };
  if (type) where.category = type;
  // Severity/source live as `severity:<level>` / `source:<value>` tags. Both must
  // survive simultaneous filtering, so they go through AND instead of two plain
  // `where.tags` assignments (the second would silently clobber the first).
  const tagConditions: { contains: string }[] = [];
  if (severity) tagConditions.push({ contains: `severity:${severity}` });
  // NOTE: source keeps the JSON-serialized quotes in the needle — real source values
  // have prefix pairs (vuln_scan / vuln_scan_audit), so an unquoted contains would
  // cross-match them; severity values have no such pairs and stay unquoted as-is.
  if (source) tagConditions.push({ contains: `"source:${source}"` });
  if (tagConditions.length === 1) where.tags = tagConditions[0];
  else if (tagConditions.length > 1) where.AND = tagConditions.map((c) => ({ tags: c }));
  if (themeId) where.themeId = themeId;
  if (status === 'open') where.sourceId = 'open';
  else if (status === 'task_created') where.sourceId = { startsWith: 'task_' };
  else if (status === 'dismissed') where.sourceId = 'dismissed';
  else if (status === 'resolved') where.sourceId = 'resolved';
  // status === 'all' → no sourceId filter.

  const [entries, total] = await Promise.all([
    prisma.knowledgeEntry.findMany({
      where,
      orderBy: [{ confidence: 'desc' }, { createdAt: 'desc' }],
      take: limit,
      skip: offset,
      select: CONCERN_SELECT,
    }),
    prisma.knowledgeEntry.count({ where }),
  ]);

  const concerns = entries.map(toConcernEntry);
  const linked = await fetchLinkedIssues(concerns.map((c) => c.id));
  for (const concern of concerns) concern.linkedIssue = linked.get(concern.id) ?? null;

  return { concerns, total };
}

/**
 * Fetches a single concern by id, enriched with its linked GitHub issue.
 *
 * @param concernId - Concern id / 懸念ID
 * @returns Concern or null when not found / 懸念、無ければ null
 */
export async function getConcern(concernId: number): Promise<ConcernEntry | null> {
  if (!isValidConcernId(concernId)) return null;
  const row = await prisma.knowledgeEntry.findFirst({
    where: { id: concernId, sourceType: 'concern' },
    select: CONCERN_SELECT,
  });
  if (!row) return null;
  const concern = toConcernEntry(row);
  const linked = await fetchLinkedIssues([concern.id]);
  concern.linkedIssue = linked.get(concern.id) ?? null;
  return concern;
}

/**
 * Concern counts by status and type.
 *
 * @returns Aggregate stats / 集計統計
 */
export async function getConcernStats(): Promise<{
  open: number;
  taskCreated: number;
  dismissed: number;
  resolved: number;
  byType: Array<{ type: string; count: number }>;
}> {
  const base = { sourceType: 'concern' as const, forgettingStage: 'active' };
  const [open, taskCreated, dismissed, resolved, grouped] = await Promise.all([
    prisma.knowledgeEntry.count({ where: { ...base, sourceId: 'open' } }),
    prisma.knowledgeEntry.count({ where: { ...base, sourceId: { startsWith: 'task_' } } }),
    prisma.knowledgeEntry.count({ where: { ...base, sourceId: 'dismissed' } }),
    prisma.knowledgeEntry.count({ where: { ...base, sourceId: 'resolved' } }),
    prisma.knowledgeEntry.groupBy({
      by: ['category'],
      where: { ...base, sourceId: 'open' },
      _count: { id: true },
    }),
  ]);
  return {
    open,
    taskCreated,
    dismissed,
    resolved,
    byType: grouped.map((g) => ({ type: g.category, count: g._count.id })),
  };
}
