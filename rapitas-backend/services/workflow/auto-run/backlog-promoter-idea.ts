/**
 * backlog-promoter-idea
 *
 * Promotes one idea into a task, plus the two bookkeeping writes every
 * promotion shares (auto-created mark, decision-ledger filing). Split out of
 * backlog-promoter-execute.ts (file-size limit). Not responsible for choosing
 * what to promote.
 */
import { prisma } from '../../../config/database';
import { createLogger } from '../../../config/logger';
import { markIdeaAsUsed } from '../../memory/idea-box-service';
import { ideaTaskSpec } from '../../memory/idea-task-spec';
import { createTask } from '../../task/task-mutations';
import { logCycleEvent } from '../../observability';

const log = createLogger('auto-run:backlog-promoter');

/** Mark a freshly created task as backlog-promoted (best-effort). */
export async function markAutoCreated(taskId: number): Promise<void> {
  await prisma.task
    .update({ where: { id: taskId }, data: { autoCreatedFromBacklog: true } })
    .catch((err) => log.warn({ err, taskId }, '[backlog-promoter] Failed to mark autoCreated'));
}

/**
 * Record the filing in the decision ledger — what was promoted and what it is
 * expected to achieve — so the promotion can later be shown to have been worth
 * making. Never blocks the promotion it describes.
 */
export async function recordFiling(decision: {
  taskId: number;
  source: 'concern' | 'idea';
  sourceId: number;
  title: string;
  basis: string;
  expectation: string;
}): Promise<void> {
  await import('../../decision-ledger')
    .then(({ recordFilingDecision }) => recordFilingDecision(decision))
    .catch(() => {});
}

/** Promote one idea; returns true when a task was created. */
export async function promoteIdea(
  themeId: number,
  idea: { id: number; title: string; content: string; priority: string; themeId: number | null },
): Promise<boolean> {
  // NOTE: Uncategorized (themeless) ideas must never be auto-promoted — a human
  // hasn't decided which repo they belong to yet. The per-theme listIdeas query
  // already excludes them; this guard replaces the old `?? themeId` fallback
  // that would have silently adopted one into the current theme if any future
  // caller passed it through.
  if (idea.themeId == null) {
    log.info({ themeId, ideaId: idea.id }, '[backlog-promoter] Skipped uncategorized idea');
    return false;
  }
  try {
    const task = await createTask(prisma, {
      title: `[Idea] ${idea.title}`.slice(0, 200),
      ...ideaTaskSpec(idea),
      priority: idea.priority,
      status: 'todo',
      themeId: idea.themeId,
    });
    if (!task) return false;
    await markAutoCreated(task.id);
    await markIdeaAsUsed(idea.id, task.id).catch(() => {});
    log.info(
      { themeId, ideaId: idea.id, taskId: task.id, priority: idea.priority },
      '[backlog-promoter] Promoted idea to task',
    );
    logCycleEvent('backlog.promoted', {
      theme: themeId,
      task: task.id,
      kind: 'idea',
      ideaId: idea.id,
      priority: idea.priority,
      msg: 'idea promoted to task (起票)',
    });
    await recordFiling({
      taskId: task.id,
      source: 'idea',
      sourceId: idea.id,
      title: idea.title,
      basis: `優先度 ${idea.priority} のアイデア`,
      expectation: 'このアイデアの効果が実際に得られる',
    });
    return true;
  } catch (err) {
    log.warn({ err, themeId, ideaId: idea.id }, '[backlog-promoter] Idea promote failed');
    return false;
  }
}
