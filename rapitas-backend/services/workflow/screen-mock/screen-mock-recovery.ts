/**
 * screen-mock-recovery
 *
 * Draws again a mock round that a backend restart left at "generating" (12-26: 2323, 2325
 * and 2332 showed only 作り直す for a day and a half, because the drawing died with the
 * process and nothing picked it up). Run by the workflow reconciler. Not responsible for
 * drawing the mocks (screen-mock-settle.ts, screen-mock-single.ts).
 */
import { prisma } from '../../../config';
import { createLogger } from '../../../config/logger';
import { readQuestionMetadata } from '../question-kind-resolver';
import { readWorkflowFile } from '../workflow-file-utils';
import {
  SCREEN_MOCK_CAUSES,
  readScreenMockMeta,
  type ScreenMockMeta,
} from './screen-mock-question';
import { isMockGeneratingHere } from './screen-mock-inflight';

export { clearMockGenerating, markMockGenerating } from './screen-mock-inflight';

const log = createLogger('screen-mock-recovery');

/**
 * Age after which a generating round nobody here is drawing counts as stranded. A round is
 * marked before its row is written, so this only covers a row written by another process.
 */
export const STRANDED_AFTER_MS = 2 * 60_000;

/** Rows read per pass; tasks waiting on a question are few. */
const MAX_TASKS = 200;

async function drawAgain(taskId: number, pauseId: number, meta: ScreenMockMeta): Promise<void> {
  const { loadMockTask, applySingleAnswer } = await import('./screen-mock-single-answer');
  if (meta.variant === 'single') {
    await applySingleAnswer('regenerate', { taskId, pauseId, meta, comments: [] });
    return;
  }
  // NOTE: Same step as a person's 作り直す (screen-mock-answer.ts), so the round number moves
  // on and a late result of the dead drawing could not overwrite it.
  const { askScreenMock } = await import('./screen-mock-settle');
  await askScreenMock(await loadMockTask(taskId), {
    round: meta.round + 1,
    fromStatus: 'awaiting_question',
    rejections: meta.rejections,
    previous: meta.mocks,
    researchMd: (await readWorkflowFile(taskId, 'research')) ?? '',
  });
}

/**
 * Draw again every stranded mock round.
 *
 * @param nowMs - Current time / 現在時刻
 * @returns Number of rounds drawn again / 作り直した回の数
 */
export async function recoverStrandedMockRounds(nowMs: number = Date.now()): Promise<number> {
  const tasks = await prisma.task.findMany({
    where: { workflowStatus: 'awaiting_question' },
    select: { id: true },
    orderBy: { id: 'asc' },
    take: MAX_TASKS,
  });
  let recovered = 0;
  for (const { id } of tasks) {
    if (isMockGeneratingHere(id)) continue;
    const latest = await prisma.workflowTransition.findFirst({
      where: { taskId: id, toStatus: 'awaiting_question' },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: { id: true, cause: true, metadata: true, createdAt: true },
    });
    if (latest?.cause !== SCREEN_MOCK_CAUSES.question) continue;
    const meta = readScreenMockMeta(readQuestionMetadata(latest.metadata));
    if (meta.state !== 'generating') continue;
    if (nowMs - latest.createdAt.getTime() < STRANDED_AFTER_MS) continue;
    try {
      log.warn({ taskId: id, round: meta.round }, '[screen-mock] drawing a stranded round again');
      await drawAgain(id, latest.id, meta);
      recovered++;
    } catch (err) {
      log.warn({ err, taskId: id }, '[screen-mock] could not draw a stranded round again');
    }
  }
  return recovered;
}
