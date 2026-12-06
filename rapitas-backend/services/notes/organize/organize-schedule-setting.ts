/**
 * OrganizeScheduleSetting
 *
 * Reads a workspace's `UserSettings.noteOrganizeScheduledEnabled` (nav78
 * design §1.5 / §3.4, Q2 = (b)): the workspace's row via `findFirst` with an
 * explicit `workspaceId`, and the column default (off) when there is no row,
 * the row predates the column, or it cannot be read.
 * Not responsible for writing it — see routes/system/settings.
 */
import { createLogger } from '../../../config/logger';
import type { PrismaInstance } from '../note-record';
import { requestWorkspaceId } from '../note-scope';

const log = createLogger('notes:organize:schedule-setting');

/**
 * The value a settings row carries, with the column default for a row that
 * has none (a Prisma client generated before the column existed omits it).
 *
 * @param row - The settings row, or null when the workspace has none / 設定行
 * @returns Whether the scheduled organize is on / 定期の自動整理が有効か
 */
export function noteOrganizeScheduledEnabledOf(
  row: Record<string, unknown> | null | undefined,
): boolean {
  // NOTE: Only a stored `true` turns it on — Q2 (b) makes off the default.
  return row?.noteOrganizeScheduledEnabled === true;
}

/**
 * Whether the scheduled organize is on for the current workspace (the one
 * the job established with runInWorkspace; null = the NULL partition).
 *
 * @param db - Client / クライアント
 * @returns true only when the workspace turned it on / 有効にされているときだけ true
 */
export async function isNoteOrganizeScheduledEnabled(db: PrismaInstance): Promise<boolean> {
  try {
    // NOTE: No `select` — a client generated before the column was added
    // would reject selecting it; the whole row is read and narrowed instead.
    const row = await db.userSettings.findFirst({
      where: { workspaceId: requestWorkspaceId() },
    });
    return noteOrganizeScheduledEnabledOf(row as Record<string, unknown> | null);
  } catch (err) {
    // Fail closed: notes are never moved unattended on a setting that could not be read.
    log.warn({ err }, 'noteOrganizeScheduledEnabled could not be read; not organizing');
    return false;
  }
}
