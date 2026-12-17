/**
 * screen-mock-result-override
 *
 * The result check of a review-hold override (#1977): the binding and hold an override carried are
 * kept on the question row, and 「このとおりでよい」 publishes with them (there is no review receipt
 * on this path, so the ordinary pipeline resume cannot run). Not responsible for raising the
 * question (screen-mock-result-question.ts) or for the ordinary answer path (-answer.ts).
 */
import { prisma } from '../../../config';
import { createLogger } from '../../../config/logger';
import { ValidationError } from '../../../middleware/error-handler';
import { readQuestionMetadata } from '../question-kind-resolver';
import type { OverridePublisher } from '../publish/override-publisher';
import type { OverrideBinding } from '../review-hold-publish';
import type { ReviewHoldDetails } from '../review-hold';
import { readWorkflowFile } from '../workflow-file-utils';
import { SCREEN_MOCK_CAUSES } from './screen-mock-question';
import { writeTransitionStrict } from './screen-mock-store';
import { latestResultRow } from './screen-mock-result-question';

const log = createLogger('screen-mock-result');

/** What an override stores on its result question. */
export interface ResultOverride {
  binding: OverrideBinding;
  hold: ReviewHoldDetails;
  resolvedBy: string;
}

let publisher: OverridePublisher | null = null;

/**
 * Register the commit/PR operations (services may not import routes).
 *
 * @param p - The publisher the review-hold route uses / review-hold ルートと同じ publisher
 */
export function registerResultOverridePublisher(p: OverridePublisher): void {
  publisher = p;
}

/**
 * The override stored with the newest result question, if it has one.
 *
 * @param taskId - Task / タスク
 * @returns The override, or null for an ordinary question / override 由来でなければ null
 */
export async function readResultOverride(taskId: number): Promise<ResultOverride | null> {
  const row = await prisma.workflowTransition.findFirst({
    where: { taskId, cause: SCREEN_MOCK_CAUSES.resultQuestion },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { metadata: true },
  });
  const raw = readQuestionMetadata(row?.metadata).override as Partial<ResultOverride> | undefined;
  if (!raw || !raw.binding || !raw.hold) return null;
  return { binding: raw.binding, hold: raw.hold, resolvedBy: String(raw.resolvedBy ?? '') };
}

/**
 * 「このとおりでよい」 on a question an override raised: record the confirmation, move the task back
 * to verify_done and start the held publication once.
 *
 * @param taskId - Task / タスク
 * @param base - Metadata shared by the rows of this answer / 回答の共通メタ
 * @returns False when the newest question carries no override (the caller refuses) / override が無ければ false
 * @throws {ValidationError} The override exists but no publisher was registered / publisher 未登録
 */
export async function confirmOverrideResult(
  taskId: number,
  base: Record<string, unknown>,
): Promise<boolean> {
  const override = await readResultOverride(taskId);
  if (!override) return false;
  const run = publisher;
  // Refused before any change, so the answer can be sent again.
  if (!run) throw new ValidationError('公開の準備ができていないため続行できません。');
  const savedContent = (await readWorkflowFile(taskId, 'verify')) ?? '';
  if ((await latestResultRow(taskId))?.cause !== SCREEN_MOCK_CAUSES.resultConfirmed) {
    await writeTransitionStrict({
      taskId,
      fromStatus: 'awaiting_question',
      toStatus: 'verify_done',
      actor: 'user',
      cause: SCREEN_MOCK_CAUSES.resultConfirmed,
      metadata: base,
    });
  }
  const moved = await prisma.task.updateMany({
    where: { id: taskId, workflowStatus: 'awaiting_question' },
    data: { workflowStatus: 'verify_done', updatedAt: new Date() },
  });
  // NOTE: The conditional move is what keeps the publication to once for a doubled answer.
  if (moved.count !== 1) return true;
  // Started after this answer returns: the answer runs inside the task lifecycle lock.
  setTimeout(() => {
    void (async () => {
      const { publishAfterReviewOverride } = await import('../review-hold-publish');
      await publishAfterReviewOverride(
        taskId,
        savedContent,
        { binding: override.binding, hold: override.hold },
        run,
      );
    })().catch((err) => log.error({ err, taskId }, '[screen-result] override publication failed'));
  }, 0);
  return true;
}
