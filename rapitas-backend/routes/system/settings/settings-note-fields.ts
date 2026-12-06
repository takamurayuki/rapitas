/**
 * SettingsNoteFields
 *
 * The notes-related settings columns the settings routes mirror and write
 * together: `noteMemoryEnabled` (nav78 §2.7, default on) and
 * `noteOrganizeScheduledEnabled` (nav78 §3.4, default off). Keeps
 * settings-routes.ts to one line per handler for them.
 * Not responsible for either column's rules — see settings-note-memory.ts
 * and settings-note-organize.ts.
 */
import { prisma } from '../../../config/database';
import { noteMemoryEnabledOf } from '../../../services/notes/memory/note-memory-setting';
import type { PrismaInstance } from '../../../services/notes/note-record';
import { isNoteOrganizeScheduledEnabled } from '../../../services/notes/organize/organize-schedule-setting';
import { applyNoteMemoryEnabled } from './settings-note-memory';
import { mirrorNoteOrganizeScheduledEnabled } from './settings-note-organize';
import type { UserSettingsUpdateBody } from './settings-types';

export { saveWithNoteOrganizeSchedule } from './settings-note-organize';

/**
 * The effective values of the notes columns for GET /settings.
 *
 * NOTE: `noteOrganizeScheduledEnabled` is read from the request workspace's
 * own row (explicit condition, as the scheduled job reads it), not from
 * `row` — the unscoped row GET resolves may belong to another workspace.
 *
 * @param row - The settings row GET resolved / GETが解決した設定行
 * @returns Both values, with each column's default when absent / 既定値で補った2項目
 */
export async function noteSettingsFor(row: Record<string, unknown>): Promise<{
  noteMemoryEnabled: boolean;
  noteOrganizeScheduledEnabled: boolean;
}> {
  return {
    noteMemoryEnabled: noteMemoryEnabledOf(row),
    noteOrganizeScheduledEnabled: await isNoteOrganizeScheduledEnabled(
      prisma as unknown as PrismaInstance,
    ),
  };
}

/**
 * Write `noteMemoryEnabled` when a PATCH body carries it, and mirror both
 * columns on the response. A PATCH that carries `noteOrganizeScheduledEnabled`
 * has already written both inside the body's transaction
 * (saveWithNoteOrganizeSchedule), so only the mirroring is left then.
 *
 * @param settingsId - UserSettings row id / 対象UserSettings行のid
 * @param body - PATCH body / PATCHボディ
 * @param settingsRef - Response object to mirror the values onto / 反映先レスポンスオブジェクト
 * @throws {Error} When the noteMemoryEnabled write fails / 書き込みに失敗した場合
 */
export async function applyNoteSettings(
  settingsId: number,
  body: UserSettingsUpdateBody,
  settingsRef: Record<string, unknown>,
): Promise<void> {
  const writtenInTransaction = typeof body.noteOrganizeScheduledEnabled === 'boolean';
  await applyNoteMemoryEnabled(settingsId, body, settingsRef, writtenInTransaction);
  await mirrorNoteOrganizeScheduledEnabled(body, settingsRef);
}
