/**
 * visual-rules-task
 *
 * The visual rules of one task (task 2064): adds the completion criterion to a
 * task not yet started, and builds the section that sends the implementer and
 * verifier to docs/design/visual.md. Not responsible for choosing the rules or
 * for the criterion of newly filed tasks (the payload builders).
 */
import { prisma } from '../../../config';
import { writeTaskCriteria, type CriteriaWriteDb } from '../../task/task-criteria-write';
import { computeCriteriaRevision, criteriaListsOf } from '../../task/task-criteria-revision';
import {
  hasVisualRules,
  isVisualRulesTaskTitle,
  VISUAL_RULES_CRITERION,
} from './visual-rules-project';

const PROJECT_SELECT = {
  workingDirectory: true,
  theme: { select: { workingDirectory: true, defaultBranch: true } },
} as const;

interface ProjectRow {
  workingDirectory: string | null;
  theme: { workingDirectory: string | null; defaultBranch: string | null } | null;
}

const projectHasRules = (row: ProjectRow) =>
  hasVisualRules(
    row.workingDirectory?.trim() || row.theme?.workingDirectory,
    row.theme?.defaultBranch,
  );

/**
 * The stored acceptance criteria exactly as written; the normalised list trims
 * items and drops empty ones, which would reword them on the way back.
 */
function storedCriteria(raw: string | null, normalised: string[]): string[] {
  try {
    const parsed: unknown = JSON.parse(raw ?? '');
    if (Array.isArray(parsed) && parsed.every((item) => typeof item === 'string')) return parsed;
  } catch {
    // Not a JSON array: the normalised reading is the only list there is.
  }
  return normalised;
}

/**
 * The criteria writer, pinned to the state this module decided on: a task that
 * started in the meantime matches no row, so nothing is written.
 */
function pinnedTo(row: {
  status: string;
  workflowStatus: string | null;
  acceptanceCriteria: string | null;
}): CriteriaWriteDb {
  const db = prisma as unknown as CriteriaWriteDb;
  const { status, workflowStatus, acceptanceCriteria } = row;
  return {
    task: {
      findUnique: (args) => db.task.findUnique(args),
      updateMany: ({ where, data }) =>
        db.task.updateMany({
          where: { ...where, status, workflowStatus, acceptanceCriteria },
          data,
        }),
    },
    activityLog: db.activityLog,
  };
}

/**
 * Add the visual criterion to a screen or feature task that has not started.
 * Only appends: existing criteria are kept word for word.
 *
 * @param taskId - Task about to start its research / 調査を始めるタスク
 * @throws {Error} The rules could not be looked up or the criterion not saved / 判定か保存の失敗
 */
export async function ensureVisualCriterion(taskId: number): Promise<void> {
  const row = await prisma.task.findUnique({
    where: { id: taskId },
    select: {
      ...PROJECT_SELECT,
      title: true,
      status: true,
      workflowStatus: true,
      goals: true,
      constraints: true,
      acceptanceCriteria: true,
    },
  });
  if (!row || !isVisualRulesTaskTitle(row.title)) return;
  if (row.status === 'done' || (row.workflowStatus ?? 'draft') !== 'draft') return;
  const current = criteriaListsOf(row).acceptanceCriteria;
  if (current.includes(VISUAL_RULES_CRITERION)) return;
  const researched = await prisma.workflowFile.findFirst({
    where: { taskId: { in: [taskId] }, fileType: 'research' },
    select: { id: true },
  });
  if (researched || !(await projectHasRules(row))) return;
  const kept = storedCriteria(row.acceptanceCriteria, current);
  const written = await writeTaskCriteria(pinnedTo(row), {
    taskId,
    next: { acceptanceCriteria: [...kept, VISUAL_RULES_CRITERION] },
    expectedCriteriaRevision: computeCriteriaRevision(row),
    actor: 'system:visual_rules',
    reason: 'visual_rules_present',
    // NOTE: The default narrows whole-suite demands, which would reword existing criteria.
    keepWording: true,
  });
  if (!written.ok) throw new Error(`visual criterion not saved: ${written.reason}`);
}

/**
 * The section naming the visual documents a role must read.
 *
 * @param taskId - Task / タスク
 * @param title - Task title / タスク名
 * @param role - Which role reads it / 読む役
 * @param language - Output language / 出力言語
 * @returns The section, or '' when the task has no visual rules / 節。対象外なら空
 * @throws {Error} The task or the project cannot be read / 読み取りに失敗したとき
 */
export async function buildVisualRulesSection(
  taskId: number,
  title: string,
  role: 'implementer' | 'verifier',
  language: 'ja' | 'en',
): Promise<string> {
  // NOTE: Checked first so other tasks cost no database read.
  if (!isVisualRulesTaskTitle(title)) return '';
  const row = await prisma.task.findUnique({ where: { id: taskId }, select: PROJECT_SELECT });
  if (!row || !(await projectHasRules(row))) return '';
  const text = {
    ja: {
      head: '# 見た目の条件',
      read: '読む文書: `docs/design/visual.md`（色の変数は `docs/design/visual.css`）',
      implementer: '画面はこの決まりに従って作り、色は CSS の変数を var(--…) で使うこと。',
      verifier: '差分の画面がこの決まりに従っていることを照合すること。',
    },
    en: {
      head: '# Visual rules',
      read: 'Read: `docs/design/visual.md` (color variables: `docs/design/visual.css`)',
      implementer: 'Build screens by these rules and use colors as var(--…) CSS variables.',
      verifier: 'Check that the screens in the diff follow these rules.',
    },
  }[language];
  return `${text.head}\n\n${text.read}\n\n${text[role]}`;
}
