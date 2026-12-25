/**
 * criteria-critic-deferral
 *
 * Holds the research critic back while the researcher's criteria rewrite is not
 * settled (task 2308): judged first, the report was rejected for assuming the
 * rewrite and the question was never asked. A rewrite adopted by the system is
 * critiqued within the same settlement; a person's answer is critiqued after it
 * is applied. NOT responsible for judging (phase-critic/) or for settling the
 * criteria (research-criteria-review.ts).
 */
import { prisma } from '../../config';
import { createLogger } from '../../config/logger';
import { parseSpecArray } from '../intake/spec-quality-checker';
import { extractResearchCriteriaReview } from './criteria-review';
import { reserveCritique } from './phase-critic/critic-inflight';
import type { CriticGateOutcome } from '../../routes/workflow/handlers/file-save/critic-gate';

const log = createLogger('criteria-critic-deferral');

/** A research rejection by the critic gate. */
export type CriticRejection = NonNullable<CriticGateOutcome['criticRejection']>;

/** A critique taken over by the criteria settlement. */
export interface DeferredCritic {
  /** Critique once; later calls return the same result. */
  run(): Promise<CriticRejection | null>;
  /** Drop the reservation. Safe to call more than once. */
  release(): void;
}

// NOTE: In memory on purpose — the save and the settlement run in one request.
// A restart in between leaves research_done, as a restart mid-critique already does.
const pending = new Map<
  number,
  { researchMd: string; workflowMode: string | null; release: () => void }
>();

async function critique(
  taskId: number,
  researchMd: string,
  workflowMode: string | null,
): Promise<CriticRejection | null> {
  // NOTE: The gate is reused for its time limit and fail-open behaviour.
  const { runPhaseCriticGate } =
    await import('../../routes/workflow/handlers/file-save/critic-gate');
  const gate = await runPhaseCriticGate({
    taskId,
    fileType: 'research',
    newStatus: 'research_done',
    savedContent: researchMd,
    workflowMode,
    criteriaSettled: true,
  });
  return gate.criticRejection;
}

/**
 * Hold the critic back when the saved report asks to rewrite the criteria of a
 * development task. An unreadable task is judged at once.
 *
 * @param taskId - Task whose research.md was saved / research.md を保存したタスク
 * @param researchMd - The saved report / 保存した調査結果
 * @returns True when the critique was held back / 批評を後回しにした場合 true
 */
export async function deferResearchCritic(taskId: number, researchMd: string): Promise<boolean> {
  try {
    const row = (await prisma.task.findUnique({
      where: { id: taskId },
      include: { theme: { select: { isDevelopment: true } } },
    })) as unknown as {
      workflowStatus: string | null;
      workflowMode?: string | null;
      acceptanceCriteria: unknown;
      theme: { isDevelopment: boolean } | null;
    } | null;
    if (!row?.theme?.isDevelopment || row.workflowStatus !== 'research_done') return false;
    const criteria = parseSpecArray(row.acceptanceCriteria);
    if (criteria.length === 0) return false;
    if (extractResearchCriteriaReview(researchMd, criteria)?.verdict !== 'revise') return false;
    // NOTE: Reserved so the next phase cannot start on a report nobody judged.
    pending.get(taskId)?.release();
    pending.set(taskId, {
      researchMd,
      workflowMode: row.workflowMode ?? null,
      release: reserveCritique(taskId),
    });
    return true;
  } catch (err) {
    log.warn({ err, taskId }, '[criteria-critic] could not check the report — judging it now');
    return false;
  }
}

/**
 * Take over the critique held back for this report.
 *
 * @param taskId - Task being settled / 確定中のタスク
 * @param researchMd - The report being settled / 確定中の調査結果
 * @returns The held critique, or null when none matches / 保留分。無ければ null
 */
export function takeDeferredCritic(taskId: number, researchMd: string): DeferredCritic | null {
  const entry = pending.get(taskId);
  if (!entry || entry.researchMd !== researchMd) return null;
  pending.delete(taskId);
  let result: Promise<CriticRejection | null> | undefined;
  return {
    run: () => (result ??= critique(taskId, entry.researchMd, entry.workflowMode)),
    release: entry.release,
  };
}

/**
 * Critique the research once the person's answer settled the criteria. The task
 * is at research_done only while the critic reads it, so the gate records and
 * rolls back as it does on a save. The caller holds the task lifecycle lock.
 *
 * @param taskId - Task whose question was answered / 回答を受けたタスク
 * @returns The rejection, or null when the report passes or is not judged / 不合格の内容。それ以外は null
 */
export async function critiqueAnsweredResearch(taskId: number): Promise<CriticRejection | null> {
  const release = reserveCritique(taskId);
  try {
    // NOTE: Lazy — many tests stub workflow-file-utils without readWorkflowFile, and a
    // static import would break every file that loads the criteria settlement.
    const { readWorkflowFile } = await import('./workflow-file-utils');
    const research = await readWorkflowFile(taskId, 'research');
    if (!research) {
      log.warn({ taskId }, '[criteria-critic] no research.md to judge after the answer');
      return null;
    }
    const row = await prisma.task.findUnique({
      where: { id: taskId },
      select: { workflowMode: true },
    });
    const moved = await prisma.task.updateMany({
      where: { id: taskId, workflowStatus: 'awaiting_question' },
      data: { workflowStatus: 'research_done', updatedAt: new Date() },
    });
    if (moved.count === 0) return null;
    let rejection: CriticRejection | null = null;
    try {
      rejection = await critique(taskId, research, row?.workflowMode ?? null);
    } catch (err) {
      log.warn({ err, taskId }, '[criteria-critic] the critic failed — going on');
    }
    if (!rejection) {
      await prisma.task.updateMany({
        where: { id: taskId, workflowStatus: 'research_done' },
        data: { workflowStatus: 'awaiting_question', updatedAt: new Date() },
      });
    }
    return rejection;
  } finally {
    release();
  }
}
