/**
 * Publication stage status
 *
 * Attaches `publicationStage` (the post-verify step running right now) to
 * task-list rows and their subtasks. Independent of auto-run: a manual run
 * publishes too. Read-only.
 */
import type { PrismaClient } from '../../generated/prisma-postgres';
import { applyDisplayMergeWait } from '../workflow/awaiting-ci-display';
import { hasUnabandonedPublication } from '../workflow/publish/publication-activity';
import { readPostVerify } from '../workflow/verify-review-stage';
import { derivePostVerifyState, type PostVerify } from '../workflow/verify-stage/post-verify-state';
import { pickCardStage, type CardStage } from '../workflow/verify-stage/card-stage';
import { readTaskStageRecords } from '../workflow/verify-stage/stage-query';

/** Minimal shape this module needs from a task-list row. */
export interface TaskLikeForPublicationStage {
  id: number;
  status: string;
  workflowStatus?: string | null;
  haltReason?: string | null;
  publicationStage?: CardStage | null;
  postVerify?: PostVerify | null;
  subtasks?: TaskLikeForPublicationStage[];
}

async function stageOf(
  prisma: PrismaClient,
  task: TaskLikeForPublicationStage,
): Promise<CardStage | null> {
  // `blocked` stays in: a PR retry publishes while the task is still blocked.
  if (task.status === 'done' || task.status === 'cancelled') return null;
  // Without live work an unfinished record is history, and is not even read.
  if (!hasUnabandonedPublication(task.id)) return null;
  try {
    return pickCardStage(await readTaskStageRecords(prisma, task.id));
  } catch {
    // A stage that cannot be proven is not claimed.
    return null;
  }
}

/**
 * NOTE: After the publication ended, a verify_done row still has a word on the task's own
 * page (the settle record decides it), while the card fell back to 「PR 準備中」 for a PR
 * that already waited for CI (task 1965, 2026-12-17). The same records are read here, on
 * the injected client; such rows are few. A failed read claims nothing.
 */
async function settledPostVerify(
  prisma: PrismaClient,
  task: TaskLikeForPublicationStage,
): Promise<PostVerify | null> {
  const read = await readTaskStageRecords(prisma, task.id).catch(() => null);
  if (!read) return null;
  const derived = derivePostVerifyState({
    taskStatus: task.status,
    haltReason: task.haltReason ?? null,
    gate: null,
    decided: false,
    live: false,
    records: {
      stages: read.stages.map((p) => ({ ...p, publicationId: p.started.publicationId })),
      settles: read.settles,
    },
    delivery: null,
    awaitingCi: false,
  });
  return applyDisplayMergeWait(task.id, task, derived, prisma);
}

/**
 * Set `publicationStage` (a value or null) on every task and nested subtask.
 * Null is written explicitly so a merged client cache drops an old value.
 *
 * @param prisma - Prisma client. / Prismaクライアント
 * @param tasks - Task rows to annotate in place. / 注釈対象のタスク
 */
export async function attachPublicationStage(
  prisma: PrismaClient,
  tasks: TaskLikeForPublicationStage[],
): Promise<void> {
  for (const task of tasks) {
    task.publicationStage = await stageOf(prisma, task);
    // Only while the publication is live: the list must not read the CI wait per row.
    const open = task.status !== 'done' && task.status !== 'cancelled';
    task.postVerify =
      open && hasUnabandonedPublication(task.id)
        ? await readPostVerify(task.id, null, false)
        : open && task.workflowStatus === 'verify_done'
          ? await settledPostVerify(prisma, task)
          : null;
    if (task.subtasks?.length) await attachPublicationStage(prisma, task.subtasks);
  }
}
