/**
 * screen-mock-backstop
 *
 * The check after the plan (#2056): a plan that changes screen files, with no chosen mock and
 * no internal-fix declaration, is taken back to research_done and asked about, so a missed
 * `changesScreen` cannot reach implementation. Not responsible for generating the mocks
 * (screen-mock-settle.ts) or for the check before the PR (screen-mock-result-question.ts).
 */
import { prisma } from '../../../config/database';
import { createLogger } from '../../../config/logger';
import { awaitCriticSettled, hasCritiqueInFlight } from '../phase-critic/critic-inflight';
import { parsePlanDeclaration } from '../plan-deviation/declaration-parser';
import { extractTaskFit } from '../task-fit/task-fit';
import { screenFilesOf } from './screen-file-kinds';

const log = createLogger('screen-mock-backstop');

const CAUSE = 'screen_mock_plan_backstop';

/**
 * `clear`: go on. `deferred`: judged again once the plan critique ends. `stopped`: the plan must
 * not be approved. `unreadable`: nothing was changed, and the plan must not be approved either.
 */
export interface ScreenMockBackstop {
  verdict: 'clear' | 'deferred' | 'stopped' | 'unreadable';
  /** The task's status after a `stopped` verdict. / stopped のときの現在の状態 */
  status?: string;
}

/** Screen files of a plan that no chosen mock and no declaration covers. */
async function uncoveredScreenFiles(taskId: number): Promise<string[]> {
  // NOTE: Read directly, not through readWorkflowFile, which turns a failed read into "no plan".
  const plan = await prisma.workflowFile.findFirst({
    where: { taskId, fileType: 'plan' },
    orderBy: { updatedAt: 'desc' },
    select: { content: true },
  });
  const files = screenFilesOf(parsePlanDeclaration(plan?.content).declaration.files);
  if (files.length === 0) return [];
  const { alreadyChosen } = await import('./screen-mock-store');
  if (await alreadyChosen(taskId)) return [];
  const { readWorkflowFile } = await import('../workflow-file-utils');
  const fit = extractTaskFit((await readWorkflowFile(taskId, 'research')) ?? '');
  // The declaration only counts while the research itself does not say the screen changes.
  if (fit?.changesScreen !== true && fit?.screenInternalFix) return [];
  return files;
}

/** Take the plan back and ask for mocks. Returns the status the task is left at. */
async function takeBackAndAsk(taskId: number, files: string[]): Promise<string | undefined> {
  // The status change and its record commit together, only while the plan is still unapproved.
  const moved = await prisma.$transaction(async (tx) => {
    const claimed = await tx.task.updateMany({
      where: { id: taskId, workflowStatus: 'plan_created' },
      data: { workflowStatus: 'research_done', updatedAt: new Date() },
    });
    if (claimed.count !== 1) return false;
    await tx.workflowTransition.create({
      data: {
        taskId,
        fromStatus: 'plan_created',
        toStatus: 'research_done',
        actor: 'system',
        cause: CAUSE,
        phase: 'plan',
        metadata: JSON.stringify({ files }),
        invariantViolation: false,
        invariantMessage: null,
      },
    });
    return true;
  });
  if (moved) {
    const { archiveWorkflowFile } = await import('../workflow-file-utils');
    await archiveWorkflowFile(taskId, 'plan');
    const task = await prisma.task.findUnique({
      where: { id: taskId },
      select: {
        id: true,
        title: true,
        description: true,
        acceptanceCriteria: true,
        constraints: true,
        workflowStatus: true,
      },
    });
    if (task) {
      const { askScreenMock } = await import('./screen-mock-settle');
      await askScreenMock(task, {
        round: 1,
        fromStatus: 'research_done',
        rejections: [],
        previous: [],
        claim: true,
      });
    }
  }
  return currentStatus(taskId);
}

async function currentStatus(taskId: number): Promise<string | undefined> {
  const now = await prisma.task.findUnique({
    where: { id: taskId },
    select: { workflowStatus: true },
  });
  return now?.workflowStatus ?? undefined;
}

/**
 * Judge a plan before anything can approve it.
 *
 * @param taskId - Task at plan_created / plan_created のタスク
 * @param onCriticSettled - Re-runs the approval after a running critique ends / 批評の終了後に承認を呼び直す
 * @returns The verdict; never throws / 判定。例外は投げない
 */
export async function applyScreenMockPlanBackstop(
  taskId: number,
  onCriticSettled: () => Promise<void>,
): Promise<ScreenMockBackstop> {
  let files: string[];
  try {
    files = await uncoveredScreenFiles(taskId);
  } catch (err) {
    log.warn({ err, taskId }, '[screen-mock] plan could not be judged — not approving');
    return { verdict: 'unreadable' };
  }
  if (files.length === 0) return { verdict: 'clear' };
  // NOTE: Moving the status now would make a late critique bounce miss and be discarded.
  if (hasCritiqueInFlight(taskId)) {
    void awaitCriticSettled(taskId)
      .then(onCriticSettled)
      .catch((err) => log.warn({ err, taskId }, '[screen-mock] held backstop failed'));
    return { verdict: 'deferred' };
  }
  try {
    return { verdict: 'stopped', status: await takeBackAndAsk(taskId, files) };
  } catch (err) {
    log.error({ err, taskId }, '[screen-mock] could not take the plan back — not approving');
    // The rollback may already be committed, so the status is read back rather than assumed.
    const status = await currentStatus(taskId).catch(() => undefined);
    return { verdict: 'stopped', status: status ?? 'plan_created' };
  }
}
