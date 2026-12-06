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
import { noteMemoryEnabledOf } from '../../../services/notes/memory/note-memory-setting';
import { noteOrganizeScheduledEnabledOf } from '../../../services/notes/organize/organize-schedule-setting';
import { applyNoteMemoryEnabled } from './settings-note-memory';
import { applyNoteOrganizeScheduledEnabled } from './settings-note-organize';
import type { UserSettingsUpdateBody } from './settings-types';

/**
 * The effective values of the notes columns for GET /settings.
 *
 * @param row - The settings row / 設定行
 * @returns Both values, with each column's default when absent / 既定値で補った2項目
 */
export function noteSettingsOf(row: Record<string, unknown>): {
  noteMemoryEnabled: boolean;
  noteOrganizeScheduledEnabled: boolean;
} {
  return {
    noteMemoryEnabled: noteMemoryEnabledOf(row),
    noteOrganizeScheduledEnabled: noteOrganizeScheduledEnabledOf(row),
  };
}

/**
 * Write the notes columns a PATCH body carries and mirror both on the response.
 *
 * @param settingsId - UserSettings row id / 対象UserSettings行のid
 * @param body - PATCH body / PATCHボディ
 * @param settingsRef - Response object to mirror the values onto / 反映先レスポンスオブジェクト
 * @throws {Error} When a write fails / 書き込みに失敗した場合
 */
export async function applyNoteSettings(
  settingsId: number,
  body: UserSettingsUpdateBody,
  settingsRef: Record<string, unknown>,
): Promise<void> {
  await applyNoteMemoryEnabled(settingsId, body, settingsRef);
  await applyNoteOrganizeScheduledEnabled(settingsId, body, settingsRef);
}
