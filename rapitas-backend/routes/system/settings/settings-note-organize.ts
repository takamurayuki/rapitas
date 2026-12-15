/**
 * SettingsNoteOrganize
 *
 * Reads and writes `UserSettings.noteOrganizeScheduledEnabled` (nav78 design
 * §1.5 / §3.4, Q2 = (b)) on the row of the request's workspace — the NULL
 * partition included — by an explicit `workspaceId` condition, the same row
 * the scheduled job reads (organize-schedule-setting). A PATCH that carries
 * it saves it in one transaction with the body update and, when present,
 * `noteMemoryEnabled`.
 * Not responsible for HTTP routing (settings-routes.ts) nor for the other
 * settings columns, whose row resolution is left as it was.
 */
import { prisma } from '../../../config/database';
import { createLogger } from '../../../config/logger';
import type { PrismaInstance, PrismaTx } from '../../../services/notes/note-record';
import { scopeWhere } from '../../../services/notes/note-scope';
import { isNoteOrganizeScheduledEnabled } from '../../../services/notes/organize/organize-schedule-setting';
import { writeNoteMemoryEnabled } from './settings-note-memory';
import type { UserSettingsUpdateBody } from './settings-types';

const log = createLogger('routes:settings:note-organize');

type UpdateData = Parameters<typeof prisma.userSettings.update>[0]['data'];
type CreateData = Parameters<typeof prisma.userSettings.create>[0]['data'];

/**
 * Store the value on the request workspace's row, creating that row when the
 * partition has none.
 *
 * NOTE: The unscoped `findFirst()` the other settings use passes straight
 * through the workspace extension when no workspace is resolved, so it can
 * return another workspace's row; this column switches unattended note moves
 * on, so it is never written there (nav78 §1.5).
 *
 * @param db - Client or transaction client / クライアント（トランザクション内も可）
 * @param value - The value to store / 保存する値
 * @throws {Error} When the read or the write fails / 読み取り・書き込みに失敗した場合
 */
export async function writeNoteOrganizeScheduledEnabled(
  db: PrismaTx,
  value: boolean,
): Promise<void> {
  const where = scopeWhere();
  try {
    // No `select`: a client generated before the column existed rejects selecting it.
    const row = await db.userSettings.findFirst({ where });
    // Cast: a client generated before the column existed does not type it.
    const data = { noteOrganizeScheduledEnabled: value };
    if (row) {
      await db.userSettings.update({ where: { id: row.id }, data: data as unknown as UpdateData });
    } else {
      await db.userSettings.create({ data: { ...where, ...data } as unknown as CreateData });
    }
  } catch (err: unknown) {
    log.warn({ err }, 'noteOrganizeScheduledEnabled persist failed');
    throw err;
  }
}

/**
 * Run the PATCH body's save, and — when the body carries
 * `noteOrganizeScheduledEnabled` — store it, and `noteMemoryEnabled` when
 * the body carries that too, in the same transaction, so a failed write of
 * either leaves none of the body's fields saved. A PATCH without it runs the
 * save as before, with no transaction (`noteMemoryEnabled` is then written
 * afterwards by applyNoteMemoryEnabled).
 *
 * @param body - PATCH body / PATCHボディ
 * @param save - Saves the body's columns with the given client / 本体の保存
 * @returns What `save` returned (the body's row) / 本体の保存結果
 * @throws {Error} When any write fails (nothing of any is kept) / いずれかの書き込みに失敗した場合
 */
export async function saveWithNoteOrganizeSchedule<T extends { id: number }>(
  body: UserSettingsUpdateBody,
  save: (db: PrismaTx) => Promise<T>,
): Promise<T> {
  const value = body.noteOrganizeScheduledEnabled;
  if (typeof value !== 'boolean') return save(prisma as unknown as PrismaTx);
  // Typed like note-write.ts: without it the callback parameter is an implicit any.
  return prisma.$transaction(async (tx: PrismaTx) => {
    const row = await save(tx);
    await writeNoteOrganizeScheduledEnabled(tx, value);
    // NOTE: Written here, not after the commit: a failure after the commit would
    // answer 500 with the body and the schedule already saved (nav78 §1.5).
    if (typeof body.noteMemoryEnabled === 'boolean') {
      await writeNoteMemoryEnabled(tx, row.id, body.noteMemoryEnabled);
    }
    return row;
  }) as Promise<T>;
}

/**
 * Put the effective value on a PATCH response: the stored value when the
 * body carried it (saveWithNoteOrganizeSchedule wrote it), otherwise the
 * request workspace's row read as the scheduled job reads it.
 *
 * @param body - PATCH body / PATCHボディ
 * @param settingsRef - Response object to mirror the value onto / 反映先レスポンスオブジェクト
 */
export async function mirrorNoteOrganizeScheduledEnabled(
  body: UserSettingsUpdateBody,
  settingsRef: Record<string, unknown>,
): Promise<void> {
  settingsRef.noteOrganizeScheduledEnabled =
    typeof body.noteOrganizeScheduledEnabled === 'boolean'
      ? body.noteOrganizeScheduledEnabled
      : await isNoteOrganizeScheduledEnabled(prisma as unknown as PrismaInstance);
}
