/**
 * SettingsNoteMemory
 *
 * Reads and writes `UserSettings.noteMemoryEnabled` (nav78 design §2.7) the way
 * the other pending-client columns are handled: a cast write, and the value
 * mirrored onto the response — with the column default (on) when the row
 * does not carry it yet (a Prisma client generated before the column existed).
 * Not responsible for HTTP routing; see settings-routes.ts.
 */
import { prisma } from '../../../config/database';
import { createLogger } from '../../../config/logger';
import { noteMemoryEnabledOf } from '../../../services/notes/memory/note-memory-setting';
import type { UserSettingsUpdateBody } from './settings-types';

const log = createLogger('routes:settings:note-memory');

/**
 * Persist `noteMemoryEnabled` when the PATCH body carries it, and make sure
 * the response always carries the effective value.
 *
 * @param settingsId - UserSettings row id / 対象UserSettings行のid
 * @param body - PATCH body (written only when defined) / PATCHボディ
 * @param settingsRef - Response object to mirror the value onto / 反映先レスポンスオブジェクト
 * @throws {Error} When the write fails; the response is left untouched / 書き込みに失敗した場合
 */
export async function applyNoteMemoryEnabled(
  settingsId: number,
  body: UserSettingsUpdateBody,
  settingsRef: Record<string, unknown>,
): Promise<void> {
  if (typeof body.noteMemoryEnabled === 'boolean') {
    const noteMemoryEnabled = body.noteMemoryEnabled;
    // NOTE: A failed write is no longer swallowed: it rejects, and the PATCH
    // handler answers 500 instead of echoing the requested value as saved
    // (the screen would show a switch the server never stored).
    try {
      await prisma.userSettings.update({
        where: { id: settingsId },
        data: { noteMemoryEnabled } as unknown as Parameters<
          typeof prisma.userSettings.update
        >[0]['data'],
      });
    } catch (err: unknown) {
      log.warn({ err }, 'noteMemoryEnabled persist failed');
      throw err;
    }
    settingsRef.noteMemoryEnabled = noteMemoryEnabled;
    return;
  }
  settingsRef.noteMemoryEnabled = noteMemoryEnabledOf(settingsRef);
}
