/**
 * task-fit-apply
 *
 * Carries the task-fit judgement into the task (#1573): a person's answer or,
 * for a task the system filed, the recommendations. Decisions go into the
 * description (every later role reads it), a chosen split files follow-up
 * tasks, and the answered question reaches the planner. Not responsible for
 * judging or for stopping the workflow.
 */
import { prisma } from '../../../config';
import { createLogger } from '../../../config/logger';
import { recordTransition } from '../transition-recorder';
import {
  dropExcludedDecisionLines,
  decisionSummary,
  readDecisionSummary,
  rewriteLegacyDecisions,
  INVESTIGATION_DECISION_HEADING,
} from '../plan-decision/split-exclusion';
import type { FitDecision, FitSplitPart, TaskFit } from './task-fit';
import type { DroppedDependency } from './auto-split/task-fit-split-parts';
import { DESIGN_QUESTION_PREFIX, SPLIT_OPTION, SPLIT_QUESTION_ID } from './task-fit-question';

const log = createLogger('task-fit-apply');

/** Transition causes of the task-fit judgement. */
export const TASK_FIT_CAUSES = {
  judged: 'task_fit_judged',
  splitApplied: 'task_fit_split_applied',
  splitFailed: 'task_fit_split_failed',
  // NOTE: Added for #1615: the check after the first plan reads it so a task a
  // person chose to keep whole is not split behind their back.
  splitDeclined: 'task_fit_split_declined',
} as const;

/** Heading of the section the decisions are written under. */
export const DECISION_HEADING = INVESTIGATION_DECISION_HEADING;

/**
 * What the question's metadata keeps so the answer can be applied. `deferred`:
 * split after the rewrite and design answers; `retry`: an automatic split
 * failed and the person is asked whether to try again (#1614).
 */
export type StoredTaskFit = Pick<TaskFit, 'split' | 'openDecisions'> & {
  mode?: 'deferred' | 'retry';
  /** Dependencies dropped for closing a cycle, kept for the split's record (R3). */
  droppedDependencies?: DroppedDependency[];
};

/** One answered question. */
export interface QuestionSelection {
  questionId: string;
  selectedKey: string | null;
}

interface Decision {
  summary: string;
  text: string;
}

const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();

/**
 * Record a task-fit transition. A failed record never stops the task.
 *
 * @param taskId - Task id / タスクID
 * @param cause - One of {@link TASK_FIT_CAUSES} / 遷移の原因
 * @param metadata - What to keep / 残す内容
 */
export async function recordTaskFit(
  taskId: number,
  cause: string,
  metadata: Record<string, unknown>,
): Promise<void> {
  await recordTransition({
    taskId,
    fromStatus: 'research_done',
    toStatus: 'research_done',
    actor: 'system',
    cause,
    phase: 'research',
    metadata,
  }).catch((err) => log.warn({ err, taskId, cause }, '[task-fit] could not record'));
}

/**
 * The description with the decisions in their section. Replaces the line of a
 * question already answered, so applying twice does not append twice.
 *
 * @param description - Current description / 現在の説明
 * @param decisions - Question and what was decided / 問いと決定
 * @returns The new description / 新しい説明
 */
export function withDecisions(description: string, decisions: Decision[]): string {
  const lines = rewriteLegacyDecisions(description, decisions).split('\n');
  const start = lines.findIndex((l) => l.trim() === DECISION_HEADING);
  const next = lines.findIndex((l, i) => i > start && /^##?\s/.test(l));
  const end = next < 0 ? lines.length : next;
  const head = start < 0 ? lines : lines.slice(0, start);
  const tail = start < 0 ? [] : lines.slice(end);
  const kept = (start < 0 ? [] : lines.slice(start + 1, end)).filter(
    (l) =>
      l.startsWith('- ') &&
      !decisions.some((d) => readDecisionSummary(l) === decisionSummary(d.summary)),
  );
  const added = decisions.map((d) => `- ${decisionSummary(d.summary)}: ${oneLine(d.text)}`);
  return [
    head.join('\n').trimEnd(),
    [DECISION_HEADING, ...kept, ...added].join('\n'),
    tail.join('\n').trim(),
  ]
    .filter(Boolean)
    .join('\n\n');
}

async function writeDecisions(taskId: number, decisions: Decision[]): Promise<void> {
  if (decisions.length === 0) return;
  // Read right before writing so an edit made meanwhile is kept.
  const row = await prisma.task.findUnique({
    where: { id: taskId },
    select: { description: true },
  });
  if (!row) return;
  await prisma.task.update({
    where: { id: taskId },
    // A decision a split did not carry here must not be written back (#1661).
    data: {
      description: dropExcludedDecisionLines(withDecisions(row.description ?? '', decisions)),
    },
  });
}

const decided = (d: FitDecision, key: string): Decision[] =>
  d.options
    .filter((o) => o.key === key)
    .map((o) => ({
      summary: d.summary,
      text: o.consequence ? `${o.label}（${o.consequence}）` : o.label,
    }));

/**
 * Adopt the recommended design choices for a task the system filed. A split
 * by purpose is filed separately (auto-split/, #1614); an older size-only
 * report is never split unattended.
 *
 * @param taskId - Task id / タスクID
 * @param fit - The researcher's report / 調査の申告
 * @returns Summaries of decisions left without a recommendation / 推奨がなく未解決の判断
 */
export async function adoptTaskFitRecommendations(taskId: number, fit: TaskFit): Promise<string[]> {
  await writeDecisions(
    taskId,
    fit.openDecisions.flatMap((d) => decided(d, d.recommended)),
  );
  return fit.openDecisions.filter((d) => !d.recommended).map((d) => d.summary);
}

/**
 * File parts 2.. as follow-ups, then narrow the task to part 1.
 *
 * NOTE: Delegates to auto-split/task-fit-split.ts (#1614) so a person's answer
 * and the automatic split file the same way. Imported here: a static import
 * would form a cycle (task-fit-split imports this module).
 */
async function applySplit(
  taskId: number,
  parts: FitSplitPart[],
  droppedDependencies: DroppedDependency[] = [],
): Promise<Decision | null> {
  const { runTaskFitSplit } = await import('./auto-split/task-fit-split');
  const { toSplitParts } = await import('./auto-split/task-fit-split-parts');
  const result = await runTaskFitSplit(taskId, toSplitParts(parts), {
    actor: 'user:task-fit',
    droppedDependencies,
  });
  return result.ok && result.decision ? result.decision : null;
}

/**
 * Apply a person's answers to the task-fit questions. Never throws.
 *
 * @param taskId - Task being answered / 回答対象のタスク
 * @param stored - `taskFit` of the question's metadata / 質問のメタデータの taskFit
 * @param selections - The person's choices / 選択結果
 * @returns True when the criteria were narrowed to part 1 / 1部目に書き換えた場合 true
 */
export async function applyTaskFitSelections(
  taskId: number,
  stored: unknown,
  selections: QuestionSelection[] | undefined,
): Promise<boolean> {
  const fit = stored as Partial<StoredTaskFit> | null | undefined;
  if (!fit || !selections?.length) return false;
  try {
    const picked = new Map(selections.map((s) => [s.questionId, s.selectedKey]));
    const parts = Array.isArray(fit.split) ? fit.split : [];
    const wantsSplit = picked.get(SPLIT_QUESTION_ID) === SPLIT_OPTION.split && parts.length >= 2;
    const dropped = Array.isArray(fit.droppedDependencies) ? fit.droppedDependencies : [];
    const split = wantsSplit ? await applySplit(taskId, parts, dropped) : null;
    if (picked.get(SPLIT_QUESTION_ID) === SPLIT_OPTION.keep && parts.length >= 2) {
      await recordTaskFit(taskId, TASK_FIT_CAUSES.splitDeclined, { stage: 'research' });
    }
    const design = (Array.isArray(fit.openDecisions) ? fit.openDecisions : []).flatMap((d) =>
      decided(d, picked.get(`${DESIGN_QUESTION_PREFIX}${d.id}`) ?? ''),
    );
    await writeDecisions(taskId, [...(split ? [split] : []), ...design]);
    return split !== null;
  } catch (err) {
    log.warn({ err, taskId }, '[task-fit] could not apply the answer');
    return false;
  }
}

/** The slice of Prisma the answer context reads. */
export interface TaskFitQuestionDb {
  workflowTransition: {
    findFirst(args: {
      where: { taskId: number; toStatus: string };
      orderBy: { createdAt: 'desc' };
      select: { cause: true; metadata: true };
    }): Promise<{ cause: string | null; metadata: string | null } | null>;
  };
}

/**
 * The answered task-fit question, for the planner: a free-text answer is only
 * there. Returns '' when the last question was not a task-fit one.
 *
 * @param db - Prisma client / Prismaクライアント
 * @param taskId - Task id / タスクID
 * @param language - Output language / 出力言語
 * @param readQuestion - Reads the task's question.md / question.md の読み取り
 * @returns Context section or '' / コンテキストの節
 */
export async function buildTaskFitAnswerContext(
  db: TaskFitQuestionDb,
  taskId: number,
  language: 'ja' | 'en',
  readQuestion: () => Promise<string | null>,
): Promise<string> {
  try {
    const question = await db.workflowTransition.findFirst({
      where: { taskId, toStatus: 'awaiting_question' },
      orderBy: { createdAt: 'desc' },
      select: { cause: true, metadata: true },
    });
    if (question?.cause !== 'criteria_review_question') return '';
    if (!JSON.parse(question.metadata ?? '{}').taskFit) return '';
    const body = await readQuestion();
    if (!body || !/^## 回答/m.test(body)) return '';
    const header =
      language === 'ja'
        ? '## 大きさと設計の判定への回答（この決定に従って計画する）'
        : '## Answers to the size and design questions (plan accordingly)';
    return `${header}\n\n${body.replace(/```json:options[\s\S]*?```/g, '').trim()}`;
  } catch (err) {
    log.warn({ err, taskId }, '[task-fit] could not read the answer — going on');
    return '';
  }
}
