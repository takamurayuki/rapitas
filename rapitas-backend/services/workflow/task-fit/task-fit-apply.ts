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
import { writeTaskCriteria, type CriteriaWriteDb } from '../../task/task-criteria-write';
import { parseSpecArray } from '../../intake/spec-quality-checker';
import { recordTransition } from '../transition-recorder';
import type { FitDecision, FitSplitPart, TaskFit } from './task-fit';
import { DESIGN_QUESTION_PREFIX, SPLIT_OPTION, SPLIT_QUESTION_ID } from './task-fit-question';

const log = createLogger('task-fit-apply');

/** Transition causes of the task-fit judgement. */
export const TASK_FIT_CAUSES = {
  judged: 'task_fit_judged',
  splitApplied: 'task_fit_split_applied',
  splitFailed: 'task_fit_split_failed',
} as const;

/** Heading of the section the decisions are written under. */
export const DECISION_HEADING = '## 決定事項（調査の判定）';

/** What the question's metadata keeps so the answer can be applied. */
export type StoredTaskFit = Pick<TaskFit, 'split' | 'openDecisions'>;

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
  const lines = description.split('\n');
  const start = lines.findIndex((l) => l.trim() === DECISION_HEADING);
  const next = lines.findIndex((l, i) => i > start && /^##?\s/.test(l));
  const end = next < 0 ? lines.length : next;
  const head = start < 0 ? lines : lines.slice(0, start);
  const tail = start < 0 ? [] : lines.slice(end);
  const kept = (start < 0 ? [] : lines.slice(start + 1, end)).filter(
    (l) => l.startsWith('- ') && !decisions.some((d) => l.startsWith(`- ${oneLine(d.summary)}: `)),
  );
  const added = decisions.map((d) => `- ${oneLine(d.summary)}: ${oneLine(d.text)}`);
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
    data: { description: withDecisions(row.description ?? '', decisions) },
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
 * Adopt the recommended choices for a task the system filed. It is never split
 * unattended: filing tasks and narrowing criteria need a person.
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

/** File parts 2.. as follow-ups waiting on the task, then narrow it to part 1. */
async function applySplit(taskId: number, parts: FitSplitPart[]): Promise<Decision | null> {
  const followUps: number[] = [];
  try {
    // NOTE: Imported here so that loading this module (the planner context
    // does) does not pull the whole task service in.
    const { createTask } = await import('../../task/task-mutations');
    const { setPrerequisites } = await import('../../task/task-dependencies');
    const task = await prisma.task.findUnique({
      where: { id: taskId },
      select: { themeId: true, acceptanceCriteria: true },
    });
    if (!task) throw new Error('task not found');
    for (const [i, part] of parts.slice(1).entries()) {
      // The marker finds a follow-up filed by an earlier, interrupted attempt.
      const marker = `分割元: #${taskId} / ${i + 2}`;
      const existing = await prisma.task.findFirst({
        where: { description: { contains: marker } },
        select: { id: true },
      });
      const filed =
        existing ??
        (await createTask(prisma, {
          title: part.title,
          description: `${marker}\n\n${part.scope}`,
          themeId: task.themeId ?? undefined,
          acceptanceCriteria: part.acceptanceCriteria,
        }));
      if (!filed) throw new Error(`could not file part ${i + 2}`);
      followUps.push(filed.id);
      const linked = await setPrerequisites(filed.id, [taskId]);
      if (!linked.ok) throw new Error(`dependency of #${filed.id} refused`);
    }
    const written = await writeTaskCriteria(prisma as unknown as CriteriaWriteDb, {
      taskId,
      next: { acceptanceCriteria: parts[0].acceptanceCriteria },
      actor: 'user:task-fit',
    });
    if (!written.ok) throw new Error(`criteria refused: ${written.reason}`);
    await recordTaskFit(taskId, TASK_FIT_CAUSES.splitApplied, {
      before: parseSpecArray(task.acceptanceCriteria),
      after: parts[0].acceptanceCriteria,
      followUpTaskIds: followUps,
    });
    const rest = followUps.map((id) => `#${id}`).join('、');
    return {
      summary: '分割',
      text: `このタスクは1部目「${parts[0].title}」（${parts[0].scope}）に絞る。残りは ${rest}`,
    };
  } catch (err) {
    log.warn({ err, taskId, followUps }, '[task-fit] split failed — the task is left as it was');
    await recordTaskFit(taskId, TASK_FIT_CAUSES.splitFailed, {
      error: err instanceof Error ? err.message : String(err),
      followUpTaskIds: followUps,
    });
    return null;
  }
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
    const split = wantsSplit ? await applySplit(taskId, parts) : null;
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
