/**
 * NoteMemorySetting
 *
 * Reads the request workspace's `UserSettings.noteMemoryEnabled` (nav78
 * design §1.5 / §2.7): the workspace's row via `findFirst` with an explicit
 * `workspaceId`, and the column default (on) when there is no row.
 * Not responsible for writing it — see routes/system/settings.
 */
import { prisma } from '../../../config/database';
import { createLogger } from '../../../config/logger';
import { requestWorkspaceId } from '../note-scope';

const log = createLogger('notes:memory:setting');

/**
 * The value a settings row carries, with the column default for a row that
 * has none (a Prisma client generated before the column existed omits it).
 *
 * @param row - The settings row, or null when the workspace has none / 設定行
 * @returns Whether notes may be passed to ラピ / ノート参照が有効か
 */
export function noteMemoryEnabledOf(row: Record<string, unknown> | null | undefined): boolean {
  const value = row?.noteMemoryEnabled;
  return typeof value === 'boolean' ? value : true;
}

/**
 * Whether ラピ may be given the request workspace's notes.
 *
 * @returns true unless the workspace turned it off / 無効にされていなければ true
 */
export async function isNoteMemoryEnabled(): Promise<boolean> {
  try {
    // NOTE: No `select` — a client generated before the column was added
    // would reject selecting it; the whole row is read and narrowed instead.
    const row = await prisma.userSettings.findFirst({
      where: { workspaceId: requestWorkspaceId() },
    });
    return noteMemoryEnabledOf(row as Record<string, unknown> | null);
  } catch (err) {
    // Fail closed: a user who turned it off must not get notes passed because
    // the setting could not be read.
    log.warn({ err }, 'noteMemoryEnabled could not be read; notes are not passed');
    return false;
  }
}
