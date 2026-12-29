/**
 * concern-backlog-mutations
 *
 * Write side of the concern backlog for existing concerns: status sync, dismiss,
 * delete and conversion into a dedicated task.
 * Does not file new concerns (concern-backlog-submit.ts) or run list queries
 * (concern-backlog-queries.ts). Public API is re-exported by concern-backlog-service.ts.
 */
import { prisma } from '../../config/database';
import { createLogger } from '../../config/logger';
import { createTask } from '../task/task-mutations';
import { specForConcernSource, type ConcernTaskSpec } from './concern-task-spec';
import { resolveDefaultThemeId } from './theme-resolution';
import { orderAfterSameReviewTask } from './concern-review-order';
import { isValidConcernId, toConcernEntry, CONCERN_SELECT } from './concern-backlog-queries';
import type { ConcernType, ConcernSeverity, ConcernEntry } from './concern-backlog-types';
import { withTypePrefix } from './concern-task-title';
import { CiRedDuplicateError, findCiRedBlocker } from '../self-improvement/ci-green-keeper-task';

const log = createLogger('memory:concern-backlog');

/**
 * Reflects a linked GitHub issue's open/closed state onto the concern.
 * Only toggles between `open` and `resolved` so it never clobbers a concern
 * that was dismissed or already turned into a task.
 *
 * @param concernId - Concern id / 懸念ID
 * @param resolved - True when the GitHub issue is closed / Issueがクローズされたか
 * @returns True when the concern's status actually changed / 変化したか
 */
export async function markConcernResolved(concernId: number, resolved: boolean): Promise<boolean> {
  if (!isValidConcernId(concernId)) return false;
  const row = await prisma.knowledgeEntry.findFirst({
    where: { id: concernId, sourceType: 'concern' },
    select: { id: true, sourceId: true },
  });
  if (!row) return false;
  const current = row.sourceId ?? 'open';
  const next = resolved ? 'resolved' : 'open';
  // Guard: only the open<->resolved pair is synced from GitHub.
  if (resolved && current !== 'open') return false;
  if (!resolved && current !== 'resolved') return false;
  await prisma.knowledgeEntry.update({ where: { id: concernId }, data: { sourceId: next } });
  log.info({ concernId, next }, 'Concern status synced from GitHub issue');
  return true;
}

/**
 * Updates a concern's status ('dismissed' or back to 'open').
 *
 * @param concernId - Concern id / 懸念ID
 * @param status - New status (dismissed | open) / 新しい状態
 * @returns True when updated / 更新できたか
 */
export async function setConcernStatus(
  concernId: number,
  status: 'dismissed' | 'open',
): Promise<boolean> {
  if (!isValidConcernId(concernId)) return false;
  const existing = await prisma.knowledgeEntry.findFirst({
    where: { id: concernId, sourceType: 'concern' },
    select: { id: true },
  });
  if (!existing) return false;
  await prisma.knowledgeEntry.update({ where: { id: concernId }, data: { sourceId: status } });
  log.info({ concernId, status }, 'Concern status updated');
  return true;
}

/** Deletes a concern. */
export async function deleteConcern(concernId: number): Promise<boolean> {
  if (!isValidConcernId(concernId)) return false;
  const existing = await prisma.knowledgeEntry.findFirst({
    where: { id: concernId, sourceType: 'concern' },
    select: { id: true },
  });
  if (!existing) return false;
  await prisma.knowledgeEntry.delete({ where: { id: concernId } });
  return true;
}

/** Severity → task priority. */
const SEVERITY_TO_PRIORITY: Record<ConcernSeverity, 'urgent' | 'high' | 'medium' | 'low'> = {
  urgent: 'urgent',
  high: 'high',
  medium: 'medium',
  low: 'low',
};

/** Type → task title prefix. */
const TYPE_PREFIX: Record<ConcernType, string> = {
  bug: '[Bug]',
  refactor: '[Refactor]',
  security: '[Security]',
  other: '[Concern]',
};

// One conversion at a time: the CI watch and the promoter may convert concerns of
// the same red together, and "no unfinished task" must hold until the task exists.
let conversionTail: Promise<unknown> = Promise.resolve();

/** What the CI watch already knows about the red run behind a concern. */
interface CiRunFacts {
  workflow?: string;
  observedAt?: Date;
}

/**
 * Refuse to convert a CI-red concern whose workflow already has a repair, and
 * link the concern to that task so the promoter does not pick it again.
 *
 * @throws {CiRedDuplicateError} When the repair exists / 修正タスクがある場合
 */
async function assertNoCiRedRepair(
  concern: ConcernEntry,
  themeId: number,
  run: CiRunFacts,
): Promise<void> {
  let workflow = run.workflow;
  if (!workflow) {
    const [theme, row] = await Promise.all([
      prisma.theme.findUnique({ where: { id: themeId }, select: { id: true, name: true } }),
      prisma.knowledgeEntry.findUnique({
        where: { id: concern.id },
        select: { contentHash: true },
      }),
    ]);
    // Loaded on demand: the filing module imports the concern service (cycle).
    const { parseCiRedTitle } = await import('../self-improvement/ci-green-keeper-filing');
    workflow = theme
      ? parseCiRedTitle(concern.title, theme, row?.contentHash ?? null)?.workflow
      : undefined;
  }
  if (!workflow) {
    log.warn({ concernId: concern.id }, 'CI-red concern names no workflow — not checked');
    return;
  }
  const blocker = await findCiRedBlocker({
    themeId,
    workflow,
    observedAt: run.observedAt ?? concern.createdAt,
  });
  if (!blocker) return;
  await prisma.knowledgeEntry.updateMany({
    where: { id: concern.id, sourceId: 'open' },
    data: { sourceId: `task_${blocker.taskId}` },
  });
  throw new CiRedDuplicateError(blocker);
}

/**
 * Converts a concern into a dedicated task (deterministically, no AI), then
 * marks the concern as task_created.
 *
 * @param concernId - Concern id / 懸念ID
 * @param specOverride - Spec used only when the origin has none of its own (auto-promotion) / 出所に仕様が無いときだけ使う仕様
 * @param run - Red-run facts of a CI concern; derived from the concern when omitted / 赤runの情報
 * @returns Created task id, or null on failure / 作成タスクID
 * @throws {CiRedDuplicateError} When the CI workflow already has a repair task / 修正タスクがある場合
 */
export async function convertConcernToTask(
  concernId: number,
  specOverride?: ConcernTaskSpec,
  run: CiRunFacts = {},
): Promise<number | null> {
  if (!isValidConcernId(concernId)) return null;
  const job = () => convert(concernId, specOverride, run);
  const next = conversionTail.then(job, job);
  conversionTail = next.catch(() => {});
  return next;
}

/** The conversion itself; only {@link convertConcernToTask} may call it. */
async function convert(
  concernId: number,
  specOverride: ConcernTaskSpec | undefined,
  run: CiRunFacts,
): Promise<number | null> {
  const row = await prisma.knowledgeEntry.findFirst({
    where: { id: concernId, sourceType: 'concern' },
    select: CONCERN_SELECT,
  });
  if (!row) return null;
  const concern = toConcernEntry(row);
  if (concern.status === 'task_created') {
    throw new Error('この懸念は既にタスク化されています');
  }

  const descriptionParts = [concern.detail];
  if (concern.location) descriptionParts.push(`\n対象箇所: ${concern.location}`);
  if (concern.originTaskId) descriptionParts.push(`発見元タスク: #${concern.originTaskId}`);
  descriptionParts.push(`種別: ${concern.type} / 重大度: ${concern.severity}`);

  const themeId = concern.themeId ?? (await resolveDefaultThemeId()) ?? undefined;
  if (concern.themeId == null && themeId != null) {
    log.info(
      { concernId, themeId },
      'Concern had no theme — assigning default theme on conversion',
    );
  }

  if (concern.source === 'ci_watch' && themeId != null) {
    await assertNoCiRedRepair(concern, themeId, run);
  }

  // Without a spec the intake gate stops and asks an operator (tasks 700/702).
  const spec = specForConcernSource(concern.source, concern.location) ?? specOverride;

  const task = await createTask(prisma, {
    title: withTypePrefix(TYPE_PREFIX[concern.type], concern.title).slice(0, 200),
    description: descriptionParts.join('\n'),
    priority: SEVERITY_TO_PRIORITY[concern.severity],
    status: 'todo',
    themeId,
    ...(spec ?? {}),
  });
  if (!task) return null;

  await prisma.knowledgeEntry.update({
    where: { id: concernId },
    data: { sourceId: `task_${task.id}` },
  });
  log.info({ concernId, taskId: task.id }, 'Concern converted to task');
  // After the sourceId update, so a failed ordering still leaves the concern converted.
  await orderAfterSameReviewTask(concern, task.id);
  return task.id;
}
