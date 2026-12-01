/**
 * Growth Ledger
 *
 * Prisma shell and public API of the growth ledger: decodes concern rows, loads
 * the raw data and delegates to the pure core (compute.ts). Read-only.
 */
import { prisma } from '../../../config/database';
import { computeGrowthLedger, DAY_MS, groupTaskEvents } from './compute';
import type {
  ConcernStatusLite,
  GrowthLedger,
  GrowthLedgerInput,
  GrowthTransitionRow,
} from './types';

export { computeGrowthLedger, groupTaskEvents } from './compute';
export type {
  ConcernLite,
  ConcernStatusLite,
  GrowthLedger,
  GrowthLedgerInput,
  GrowthLedgerWindow,
  GrowthTransitionRow,
  KbLite,
  TaskEventLite,
} from './types';

// Explicit include list (not an exclusion) so future sourceTypes (ledger-like
// rows such as concern/idea_box/hypothesis) never silently pollute metric 5.
const KB_SOURCETYPES = [
  'agent_execution',
  'user_learning',
  'task_pattern',
  'distilled_procedure',
  'consolidated',
] as const;

/** Transition causes that anchor a task into the analysis range. */
// NOTE: phase_completed:researcher/planner are the harvest path's saves — the
// one production actually uses (#1303). Counting file_saved:* alone (the PUT
// route) left criticFirstPass at total 0 through weeks of completed tasks.
const SAVE_CAUSES = [
  'file_saved:research',
  'file_saved:plan',
  'phase_completed:researcher',
  'phase_completed:planner',
] as const;

// NOTE: `loc:` is the prefix the production writer emits (submitConcern,
// concern-backlog-service.ts:202 `tags.push(`loc:${...}`)`). The long-form
// `location:` is tolerated defensively so a future writer using the
// documented long form still feeds metric 4. Order matters only for
// readability — the two prefixes cannot match the same tag.
const LOCATION_TAG_PREFIXES = ['loc:', 'location:'] as const;

/**
 * Normalizes a concern location into a recurrence key: strips trailing
 * `:line(:col)` suffixes, trims, lowercases. Line-level differences must
 * collapse to one key so "the same place resurfaced" is detected.
 *
 * @param location - Raw concern location (`path/to/file.ts:42` etc.) / 懸念のlocation生値
 * @returns Normalized key, or null when no usable location remains. / 正規化キー（無ければnull）
 */
export function normalizeConcernKey(location: string | null | undefined): string | null {
  if (!location) return null;
  const key = location
    .trim()
    .replace(/(?::\d+)+$/, '')
    .trim()
    .toLowerCase();
  return key.length > 0 ? key : null;
}

/**
 * Decodes the concern lifecycle status encoded in KnowledgeEntry.sourceId
 * (same convention as listConcerns in concern-backlog-service.ts).
 *
 * @param sourceId - Raw KnowledgeEntry.sourceId value / 懸念行のsourceId生値
 * @returns Concern lifecycle status; unknown values fall back to `open`. / 懸念の状態
 */
export function decodeConcernStatus(sourceId: string | null): ConcernStatusLite {
  if (sourceId === 'dismissed') return 'dismissed';
  if (sourceId === 'resolved') return 'resolved';
  if (sourceId?.startsWith('task_')) return 'task_created';
  return 'open';
}

/**
 * Extracts the raw location from a concern's tags JSON (a stringified string
 * array; the location entry is prefixed — see LOCATION_TAG_PREFIXES).
 *
 * @param tagsJson - Raw KnowledgeEntry.tags JSON string / 懸念行のtags生JSON
 * @returns Raw location value, or null when absent or malformed. / location生値（無ければnull）
 */
export function extractLocation(tagsJson: string): string | null {
  try {
    const tags = JSON.parse(tagsJson) as unknown;
    if (!Array.isArray(tags)) return null;
    for (const prefix of LOCATION_TAG_PREFIXES) {
      const hit = tags.find((t): t is string => typeof t === 'string' && t.startsWith(prefix));
      if (hit) return hit.slice(prefix.length);
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Loads the raw rows and delegates to the pure core. Read-only — four Prisma
 * queries, no writes.
 *
 * @param opts.windowDays - Days per window (default 7). / 窓の日数
 * @param opts.windowCount - Number of windows (default 12). / 窓の数
 * @param opts.now - Anchor time, injectable for tests. / 基準時刻
 * @returns Weekly growth ledger, newest window first. / 新しい順の成長台帳
 */
export async function computeGrowthLedgerMetrics(
  opts: { windowDays?: number; windowCount?: number; now?: Date } = {},
): Promise<GrowthLedger> {
  const windowDays = opts.windowDays ?? 7;
  const windowCount = opts.windowCount ?? 12;
  const now = opts.now ?? new Date();
  const since = new Date(now.getTime() - windowDays * windowCount * DAY_MS);

  // Two-stage fetch: (1) which tasks have an anchoring event in range, then
  // (2) those tasks' FULL transition history — a critic bounce or user
  // intervention outside the range must still flag the task (§plan: 2段クエリ).
  const anchors = await prisma.workflowTransition.findMany({
    where: {
      createdAt: { gte: since },
      OR: [{ toStatus: 'completed' }, { cause: { in: [...SAVE_CAUSES] } }],
    },
    select: { taskId: true },
    distinct: ['taskId'],
  });
  const taskIds = anchors.map((a) => a.taskId);

  const transitions: GrowthTransitionRow[] = taskIds.length
    ? await prisma.workflowTransition.findMany({
        where: { taskId: { in: taskIds } },
        select: {
          taskId: true,
          fromStatus: true,
          toStatus: true,
          actor: true,
          cause: true,
          metadata: true,
          createdAt: true,
        },
      })
    : [];

  // No lower bound on concerns: recurrence needs closed concerns that may
  // predate the analysis range (§metric4 — prior must exist before window start).
  const concernRows = await prisma.knowledgeEntry.findMany({
    where: { sourceType: 'concern', createdAt: { lte: now } },
    select: { sourceId: true, tags: true, createdAt: true },
  });

  const kbRows = await prisma.knowledgeEntry.findMany({
    where: { sourceType: { in: [...KB_SOURCETYPES] }, createdAt: { lte: now } },
    select: { createdAt: true, validatedAt: true },
  });

  const input: GrowthLedgerInput = {
    taskEvents: groupTaskEvents(transitions),
    concerns: concernRows.map((c) => ({
      key: normalizeConcernKey(extractLocation(c.tags)),
      status: decodeConcernStatus(c.sourceId),
      createdAt: c.createdAt,
    })),
    kbEntries: kbRows.map((k) => ({ createdAt: k.createdAt, validatedAt: k.validatedAt })),
  };

  return { windowDays, windows: computeGrowthLedger(input, now, windowDays, windowCount) };
}
