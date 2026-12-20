/**
 * screen-mock-split-scope
 *
 * Tells whether the part of a task that stayed after a split by purpose still changes a
 * screen. research.md covers every purpose and keeps `changesScreen: true` for the whole
 * task, so without this the part that only receives data is asked for mocks too, and the
 * person chooses twice (task 1965, 2026-12-17).
 * Not responsible for splitting or for deciding whether the whole task changes a screen.
 */
import { prisma } from '../../../config';
import { isScreenFile } from './screen-file-kinds';

const SPLIT_CAUSE = 'task_fit_split_applied';
const SCREEN_ROOT = 'rapitas-frontend/';

/**
 * Whether the part kept in the task has a screen file, of rapitas's frontend or of any project.
 *
 * NOTE: Fails closed. Only a readable split record whose kept files are all outside the
 * screen files says "no screen"; no split, an unreadable record or a missing file list keeps
 * the person's choice in place.
 *
 * @param taskId - Task / タスク
 * @returns False only when the kept part has files and none is a screen file / 残した部分に画面のファイルが1つも無いときだけ false
 * @throws The database error when the read fails / 読み出しに失敗した場合
 */
export async function keptPartHasScreen(taskId: number): Promise<boolean> {
  const row = await prisma.workflowTransition.findFirst({
    where: { taskId, cause: SPLIT_CAUSE },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { metadata: true },
  });
  if (!row) return true;
  let files: unknown;
  try {
    files = (JSON.parse(row.metadata ?? '{}') as { kept?: { files?: unknown } }).kept?.files;
  } catch {
    return true;
  }
  if (!Array.isArray(files) || files.length === 0) return true;
  // NOTE: The frontend prefix stays so no task that was asked before stops being asked.
  return files.some(
    (file) =>
      typeof file === 'string' &&
      (file.replace(/\\/g, '/').startsWith(SCREEN_ROOT) || isScreenFile(file)),
  );
}
