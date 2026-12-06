/**
 * SettingsNoteOrganize
 *
 * Reads and writes `UserSettings.noteOrganizeScheduledEnabled` (nav78 design
 * §3.4, Q2 = (b)) the same way settings-note-memory handles
 * noteMemoryEnabled: a cast write, and the value mirrored onto the response —
 * with the column default (off) when the row does not carry it yet (a Prisma
 * client generated before the column existed).
 * Not responsible for HTTP routing; see settings-routes.ts.
 */
import { prisma } from '../../../config/database';
import { createLogger } from '../../../config/logger';
import { noteOrganizeScheduledEnabledOf } from '../../../services/notes/organize/organize-schedule-setting';
import type { UserSettingsUpdateBody } from './settings-types';

const log = createLogger('routes:settings:note-organize');

// Re-exported so the GET handler mirrors the same effective value (off when absent).
export { noteOrganizeScheduledEnabledOf };

/**
 * Persist `noteOrganizeScheduledEnabled` when the PATCH body carries it, and
 * make sure the response always carries the effective value.
 *
 * @param settingsId - UserSettings row id / 対象UserSettings行のid
 * @param body - PATCH body (written only when defined) / PATCHボディ
 * @param settingsRef - Response object to mirror the value onto / 反映先レスポンスオブジェクト
 * @throws {Error} When the write fails; the response is left untouched / 書き込みに失敗した場合
 */
export async function applyNoteOrganizeScheduledEnabled(
  settingsId: number,
  body: UserSettingsUpdateBody,
  settingsRef: Record<string, unknown>,
): Promise<void> {
  if (typeof body.noteOrganizeScheduledEnabled === 'boolean') {
    const noteOrganizeScheduledEnabled = body.noteOrganizeScheduledEnabled;
    // NOTE: A failed write rejects so the PATCH answers 500 instead of echoing
    // a value the server never stored (same as noteMemoryEnabled).
    try {
      await prisma.userSettings.update({
        where: { id: settingsId },
        data: { noteOrganizeScheduledEnabled } as unknown as Parameters<
          typeof prisma.userSettings.update
        >[0]['data'],
      });
    } catch (err: unknown) {
      log.warn({ err }, 'noteOrganizeScheduledEnabled persist failed');
      throw err;
    }
    settingsRef.noteOrganizeScheduledEnabled = noteOrganizeScheduledEnabled;
    return;
  }
  settingsRef.noteOrganizeScheduledEnabled = noteOrganizeScheduledEnabledOf(settingsRef);
}
