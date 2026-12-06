/**
 * noteOrganizeScheduledEnabled settings tests (nav78 design §1.5, §3.4, Q2 = (b))
 *
 * The PATCH helper writes and mirrors the value; reads fall back to the
 * column default (off) for a missing row or a row without the column; the
 * service reads the current workspace's row with an explicit condition and
 * reads an unreadable setting as off.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';

const updates: unknown[] = [];
const finds: unknown[] = [];
let settingsRow: Record<string, unknown> | null = null;
let findFails = false;
let updateFails = false;
const userSettings = {
  update: async (args: unknown) => {
    updates.push(args);
    if (updateFails) throw new Error('db down');
    return {};
  },
  findFirst: async (args: unknown) => {
    finds.push(args);
    if (findFails) throw new Error('db down');
    return settingsRow;
  },
};
mock.module('../../../config/database', () => ({ prisma: { userSettings } }));
mock.module('../../../config/logger', () => {
  const logger = { info() {}, warn() {}, debug() {}, error() {} };
  return { createLogger: () => logger, logger, getBackendLogFilePath: () => '' };
});

const { applyNoteOrganizeScheduledEnabled } = await import('./settings-note-organize');
const { applyNoteSettings, noteSettingsOf } = await import('./settings-note-fields');
const { isNoteOrganizeScheduledEnabled, noteOrganizeScheduledEnabledOf } =
  await import('../../../services/notes/organize/organize-schedule-setting');
const { runInWorkspace } = await import('../../../services/tenancy/workspace-context');
const db = { userSettings } as never;

beforeEach(() => {
  updates.length = 0;
  finds.length = 0;
  settingsRow = null;
  findFails = false;
  updateFails = false;
});

describe('applyNoteOrganizeScheduledEnabled (PATCH /settings)', () => {
  test('writes the value and mirrors it on the response', async () => {
    const ref: Record<string, unknown> = {};
    await applyNoteOrganizeScheduledEnabled(7, { noteOrganizeScheduledEnabled: true }, ref);
    expect(updates).toEqual([{ where: { id: 7 }, data: { noteOrganizeScheduledEnabled: true } }]);
    expect(ref.noteOrganizeScheduledEnabled).toBe(true);
  });

  test('a failed write rejects and never reports the requested value as saved', async () => {
    updateFails = true;
    const ref: Record<string, unknown> = { noteOrganizeScheduledEnabled: false };
    await expect(
      applyNoteOrganizeScheduledEnabled(7, { noteOrganizeScheduledEnabled: true }, ref),
    ).rejects.toThrow('db down');
    expect(ref.noteOrganizeScheduledEnabled).toBe(false);
  });

  test('without the field nothing is written and the default (off) shows', async () => {
    const ref: Record<string, unknown> = {};
    await applyNoteOrganizeScheduledEnabled(7, {}, ref);
    expect(updates).toHaveLength(0);
    expect(ref.noteOrganizeScheduledEnabled).toBe(false);
  });

  test('without the field a stored true is kept on the response', async () => {
    const ref: Record<string, unknown> = { noteOrganizeScheduledEnabled: true };
    await applyNoteOrganizeScheduledEnabled(7, { noteMemoryEnabled: false }, ref);
    expect(updates).toHaveLength(0);
    expect(ref.noteOrganizeScheduledEnabled).toBe(true);
  });
});

describe('reading the setting', () => {
  test('no row, a row without the column, or anything but true reads as off', () => {
    expect(noteOrganizeScheduledEnabledOf(null)).toBe(false);
    expect(noteOrganizeScheduledEnabledOf({ id: 1 })).toBe(false);
    expect(noteOrganizeScheduledEnabledOf({ noteOrganizeScheduledEnabled: 'true' })).toBe(false);
    expect(noteOrganizeScheduledEnabledOf({ noteOrganizeScheduledEnabled: false })).toBe(false);
    expect(noteOrganizeScheduledEnabledOf({ noteOrganizeScheduledEnabled: true })).toBe(true);
  });

  test("reads the current workspace's row explicitly", async () => {
    settingsRow = { noteOrganizeScheduledEnabled: true };
    expect(await runInWorkspace(4, () => isNoteOrganizeScheduledEnabled(db))).toBe(true);
    expect(await isNoteOrganizeScheduledEnabled(db)).toBe(true);
    expect(finds).toEqual([{ where: { workspaceId: 4 } }, { where: { workspaceId: null } }]);
  });

  test('no row means off; an unreadable setting means off', async () => {
    expect(await isNoteOrganizeScheduledEnabled(db)).toBe(false);
    findFails = true;
    settingsRow = { noteOrganizeScheduledEnabled: true };
    expect(await isNoteOrganizeScheduledEnabled(db)).toBe(false);
  });
});

describe('the notes fields together (GET / PATCH /settings)', () => {
  test('mirror each column with its own default', () => {
    expect(noteSettingsOf({})).toEqual({
      noteMemoryEnabled: true,
      noteOrganizeScheduledEnabled: false,
    });
    expect(
      noteSettingsOf({ noteMemoryEnabled: false, noteOrganizeScheduledEnabled: true }),
    ).toEqual({ noteMemoryEnabled: false, noteOrganizeScheduledEnabled: true });
  });

  test('write both columns a PATCH carries', async () => {
    const ref: Record<string, unknown> = {};
    await applyNoteSettings(
      7,
      { noteMemoryEnabled: false, noteOrganizeScheduledEnabled: true },
      ref,
    );
    expect(updates).toEqual([
      { where: { id: 7 }, data: { noteMemoryEnabled: false } },
      { where: { id: 7 }, data: { noteOrganizeScheduledEnabled: true } },
    ]);
    expect(ref).toEqual({ noteMemoryEnabled: false, noteOrganizeScheduledEnabled: true });
  });
});
