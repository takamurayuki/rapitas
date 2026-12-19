/**
 * visual-direction-gate
 *
 * Decides, before a screen task's research, whether the project still needs a
 * visual direction: ask (and stop the task), wait for another task's question,
 * or go on (task 2061). Not responsible for making the directions or for the
 * answer.
 */
import { prisma } from '../../../config';
import { createLogger } from '../../../config/logger';
import { SCREEN_TASK_PREFIX } from '../../organization/screen-task-payload';
import { isRapitasRepository } from '../screen-mock/screen-mock-design-rules';
import { withRoundLock } from '../screen-mock/screen-mock-store';
import { generatingMeta, runVisualRound, type AskVisualInput } from './visual-direction-generate';
import { projectDocExists } from './visual-direction-presence';
import { VISUAL_CAUSES } from './visual-direction-question';
import { isVisualQuestionPending, recordVisualRound } from './visual-direction-store';

const log = createLogger('visual-direction');

/** The task fields the gate reads. */
export interface VisualGateTask {
  id: number;
  title: string;
  themeId?: number | null;
  workingDirectory?: string | null;
  theme?: { workingDirectory?: string | null; defaultBranch?: string | null } | null;
}

/** What the caller must do. */
export type VisualGate =
  | { kind: 'proceed' }
  | { kind: 'asked' }
  | { kind: 'held'; peerTaskId: number }
  | { kind: 'unreadable' };

const NOT_STARTED = [null, 'draft', 'awaiting_question'];

async function decide(
  task: VisualGateTask,
  themeId: number,
  dir: string,
  input: AskVisualInput,
): Promise<VisualGate> {
  const branch = task.theme?.defaultBranch;
  if (await projectDocExists(dir, 'design/visual.md', branch)) return { kind: 'proceed' };

  const tasks = await prisma.task.findMany({
    where: { themeId },
    select: { id: true, title: true, status: true, workflowStatus: true },
  });
  const ids = tasks.map((t) => t.id);
  const chosen = await prisma.workflowTransition.findFirst({
    where: { taskId: { in: ids }, cause: VISUAL_CAUSES.chosen },
    select: { id: true },
  });
  if (chosen) return { kind: 'proceed' };

  for (const peer of tasks.filter((t) => t.workflowStatus === 'awaiting_question')) {
    if (peer.id !== task.id && (await isVisualQuestionPending(prisma, peer.id))) {
      return { kind: 'held', peerTaskId: peer.id };
    }
  }

  const screens = tasks.filter((t) => t.title.startsWith(SCREEN_TASK_PREFIX));
  if (screens.some((t) => t.status === 'done' || !NOT_STARTED.includes(t.workflowStatus))) {
    return { kind: 'proceed' };
  }
  const researched = await prisma.workflowFile.findFirst({
    where: { taskId: { in: screens.map((t) => t.id) }, fileType: 'research' },
    select: { id: true },
  });
  if (researched) return { kind: 'proceed' };

  const claimed = await prisma.$transaction(async (tx) => {
    const moved = await tx.task.updateMany({
      where: { id: task.id, OR: [{ workflowStatus: 'draft' }, { workflowStatus: null }] },
      data: { workflowStatus: 'awaiting_question', updatedAt: new Date() },
    });
    if (moved.count === 0) return false;
    await recordVisualRound(task.id, 'draft', generatingMeta(input), tx);
    return true;
  });
  // NOTE: Lost the claim: the task changed while we looked, so the next pass judges it again.
  return claimed ? { kind: 'asked' } : { kind: 'unreadable' };
}

/**
 * Judge a task that is about to start its research.
 *
 * @param task - The task with its theme / テーマ付きのタスク
 * @returns What the caller must do; a failed read never lets the task go on / 次の動き
 */
export async function runVisualDirectionGate(task: VisualGateTask): Promise<VisualGate> {
  const themeId = task.themeId;
  const dir = task.workingDirectory?.trim() || task.theme?.workingDirectory?.trim();
  if (!task.title.startsWith(SCREEN_TASK_PREFIX) || !themeId || !dir) return { kind: 'proceed' };
  const input: AskVisualInput = { round: 1, fromStatus: 'draft', rejections: [], previous: [] };
  let gate: VisualGate;
  try {
    // rapitas has its own design rules.
    if (await isRapitasRepository(dir)) return { kind: 'proceed' };
    // NOTE: One decision at a time per theme; the negative key cannot collide with a task id.
    gate = await withRoundLock(-themeId, () => decide(task, themeId, dir, input));
  } catch (err) {
    log.warn({ err, taskId: task.id }, '[visual-direction] could not judge — holding');
    return { kind: 'unreadable' };
  }
  if (gate.kind === 'asked') await runVisualRound(task.id, input);
  return gate;
}
