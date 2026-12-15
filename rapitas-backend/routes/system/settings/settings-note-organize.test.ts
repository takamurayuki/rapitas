/**
 * noteOrganizeScheduledEnabled settings tests (nav78 design §1.5, §3.4, Q2 = (b))
 *
 * The PATCH helpers write the request workspace's row by an explicit
 * condition (creating it when missing) and mirror the value; reads fall back
 * to the column default (off) for a missing row or a row without the column;
 * GET and the job read the current workspace's row with an explicit
 * condition and read an unreadable setting as off. The route-level behaviour
 * (other workspaces' rows, the transaction) is in
 * settings-note-organize-scope.test.ts.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';

const updates: unknown[] = [];
const creates: unknown[] = [];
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
  create: async (args: unknown) => {
    creates.push(args);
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

const { writeNoteOrganizeScheduledEnabled, mirrorNoteOrganizeScheduledEnabled } =
  await import('./settings-note-organize');
const { applyNoteSettings, noteSettingsFor } = await import('./settings-note-fields');
const { isNoteOrganizeScheduledEnabled, noteOrganizeScheduledEnabledOf } =
  await import('../../../services/notes/organize/organize-schedule-setting');
const { runInWorkspace } = await import('../../../services/tenancy/workspace-context');
const db = { userSettings } as never;

beforeEach(() => {
  updates.length = 0;
  creates.length = 0;
  finds.length = 0;
  settingsRow = null;
  findFails = false;
  updateFails = false;
});

describe('writing the value (PATCH /settings)', () => {
  test("updates the request workspace's row, found by an explicit condition", async () => {
    settingsRow = { id: 7, workspaceId: 4 };
    await runInWorkspace(4, () => writeNoteOrganizeScheduledEnabled(db, true));
    expect(finds).toEqual([{ where: { workspaceId: 4 } }]);
    expect(updates).toEqual([{ where: { id: 7 }, data: { noteOrganizeScheduledEnabled: true } }]);
    expect(creates).toHaveLength(0);
  });

  test("creates the NULL partition's row when it has none", async () => {
    await writeNoteOrganizeScheduledEnabled(db, true);
    expect(finds).toEqual([{ where: { workspaceId: null } }]);
    expect(creates).toEqual([{ data: { workspaceId: null, noteOrganizeScheduledEnabled: true } }]);
    expect(updates).toHaveLength(0);
  });

  test('a failed write rejects', async () => {
    settingsRow = { id: 7, workspaceId: null };
    updateFails = true;
    await expect(writeNoteOrganizeScheduledEnabled(db, true)).rejects.toThrow('db down');
  });

  test('the response carries the value the body stored, without reading again', async () => {
    const ref: Record<string, unknown> = { noteOrganizeScheduledEnabled: false };
    await mirrorNoteOrganizeScheduledEnabled({ noteOrganizeScheduledEnabled: true }, ref);
    expect(ref.noteOrganizeScheduledEnabled).toBe(true);
    expect(finds).toHaveLength(0);
  });

  test("without the field the response reads the request workspace's row, not the body's row", async () => {
    settingsRow = { noteOrganizeScheduledEnabled: true };
    const ref: Record<string, unknown> = { noteOrganizeScheduledEnabled: false };
    await runInWorkspace(4, () => mirrorNoteOrganizeScheduledEnabled({}, ref));
    expect(ref.noteOrganizeScheduledEnabled).toBe(true);
    expect(finds).toEqual([{ where: { workspaceId: 4 } }]);
    settingsRow = null;
    await mirrorNoteOrganizeScheduledEnabled({ noteMemoryEnabled: false }, ref);
    expect(ref.noteOrganizeScheduledEnabled).toBe(false);
    expect(updates).toHaveLength(0);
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
  test("GET mirrors noteMemoryEnabled from the row and the schedule from the workspace's own row", async () => {
    expect(await noteSettingsFor({})).toEqual({
      noteMemoryEnabled: true,
      noteOrganizeScheduledEnabled: false,
    });
    // The row GET resolved says true, but the NULL partition has no row: off.
    expect(
      await noteSettingsFor({ noteMemoryEnabled: false, noteOrganizeScheduledEnabled: true }),
    ).toEqual({ noteMemoryEnabled: false, noteOrganizeScheduledEnabled: false });
    expect(finds).toEqual([{ where: { workspaceId: null } }, { where: { workspaceId: null } }]);
    settingsRow = { noteOrganizeScheduledEnabled: true };
    expect((await noteSettingsFor({})).noteOrganizeScheduledEnabled).toBe(true);
  });

  test('a PATCH with the schedule only mirrors both: they were written in its transaction', async () => {
    const ref: Record<string, unknown> = {};
    await applyNoteSettings(
      7,
      { noteMemoryEnabled: false, noteOrganizeScheduledEnabled: true },
      ref,
    );
    // Both are written with the body update (saveWithNoteOrganizeSchedule), not here.
    expect(updates).toEqual([]);
    expect(ref).toEqual({ noteMemoryEnabled: false, noteOrganizeScheduledEnabled: true });
  });

  test('a PATCH of noteMemoryEnabled without the schedule writes it here', async () => {
    const ref: Record<string, unknown> = {};
    await applyNoteSettings(7, { noteMemoryEnabled: false }, ref);
    expect(updates).toEqual([{ where: { id: 7 }, data: { noteMemoryEnabled: false } }]);
    expect(ref).toEqual({ noteMemoryEnabled: false, noteOrganizeScheduledEnabled: false });
  });
});
