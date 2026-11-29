/**
 * task-fit-split-context
 *
 * Tells the planner what an automatic split kept in this task and what it
 * moved to follow-ups (#1614). research.md still covers every purpose, so
 * without this the planner would plan the follow-ups' work too. Reads the
 * latest `task_fit_split_applied` record; not responsible for splitting.
 */
import { createLogger } from '../../../../config/logger';

const log = createLogger('task-fit-split-context');

const CAUSE = 'task_fit_split_applied';

/** The slice of Prisma the split context reads. */
export interface TaskFitSplitContextDb {
  workflowTransition: {
    findFirst(args: {
      where: { taskId: number; cause: string };
      orderBy: { createdAt: 'desc' };
      select: { cause: true; metadata: true };
    }): Promise<{ cause: string | null; metadata: string | null } | null>;
  };
}

interface Scope {
  title?: string;
  scope?: string;
  files?: string[];
  taskId?: number;
}

const files = (s: Scope) => (Array.isArray(s.files) && s.files.length > 0 ? s.files : []);

/**
 * The scope section for the planner, or '' when the task was not split.
 *
 * @param db - Prisma client / Prismaクライアント
 * @param taskId - Task id / タスクID
 * @param language - Output language / 出力言語
 * @returns Context section or '' / コンテキストの節
 */
export async function buildTaskFitSplitContext(
  db: TaskFitSplitContextDb,
  taskId: number,
  language: 'ja' | 'en',
): Promise<string> {
  try {
    const row = await db.workflowTransition.findFirst({
      where: { taskId, cause: CAUSE },
      orderBy: { createdAt: 'desc' },
      select: { cause: true, metadata: true },
    });
    if (row?.cause !== CAUSE) return '';
    const meta = JSON.parse(row.metadata ?? '{}') as { kept?: Scope; moved?: Scope[] };
    if (!meta.kept || !Array.isArray(meta.moved)) return '';
    const moved = meta.moved;
    const list = (s: Scope) => files(s).join(', ') || '-';
    if (language === 'en') {
      return [
        '## Scope of this task (split by purpose after research)',
        `This task keeps: ${meta.kept.title ?? ''} (${meta.kept.scope ?? ''})`,
        `- Files: ${list(meta.kept)}`,
        'Moved to follow-up tasks (do not plan these):',
        ...moved.map((m) => `- #${m.taskId} ${m.title ?? ''}: ${list(m)}`),
        'Leave the files of the follow-ups above out of this plan, even though research.md lists them in plannedFiles.',
      ].join('\n');
    }
    return [
      '## このタスクの範囲（調査後の自動分割）',
      `このタスクに残した目的: ${meta.kept.title ?? ''}（${meta.kept.scope ?? ''}）`,
      `- 対象ファイル: ${list(meta.kept)}`,
      '後続のタスクへ移した範囲（この計画に含めない）:',
      ...moved.map((m) => `- #${m.taskId}「${m.title ?? ''}」: ${list(m)}`),
      'research.md の plannedFiles のうち、上の後続のファイルはこの計画に含めない。',
    ].join('\n');
  } catch (err) {
    log.warn({ err, taskId }, '[task-fit] could not read the split — going on');
    return '';
  }
}
