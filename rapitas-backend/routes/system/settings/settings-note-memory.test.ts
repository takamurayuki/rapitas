/**
 * noteMemoryEnabled settings tests (nav78 design §1.5, §2.7)
 *
 * The PATCH helper writes and mirrors the value; reads fall back to the
 * column default (on) for a missing row or a row without the column; the
 * service reads the request workspace's row with an explicit condition.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';

const updates: unknown[] = [];
const finds: unknown[] = [];
let settingsRow: Record<string, unknown> | null = null;
let findFails = false;
let updateFails = false;
mock.module('../../../config/database', () => ({
  prisma: {
    userSettings: {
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
    },
  },
}));
mock.module('../../../config/logger', () => {
  const logger = { info() {}, warn() {}, debug() {}, error() {} };
  return { createLogger: () => logger, logger, getBackendLogFilePath: () => '' };
});

const { applyNoteMemoryEnabled } = await import('./settings-note-memory');
const { isNoteMemoryEnabled, noteMemoryEnabledOf } =
  await import('../../../services/notes/memory/note-memory-setting');
const { runInWorkspace } = await import('../../../services/tenancy/workspace-context');

beforeEach(() => {
  updates.length = 0;
  finds.length = 0;
  settingsRow = null;
  findFails = false;
  updateFails = false;
});

describe('applyNoteMemoryEnabled (PATCH /settings)', () => {
  test('writes the value and mirrors it on the response', async () => {
    const ref: Record<string, unknown> = {};
    await applyNoteMemoryEnabled(7, { noteMemoryEnabled: false }, ref);
    expect(updates).toEqual([{ where: { id: 7 }, data: { noteMemoryEnabled: false } }]);
    expect(ref.noteMemoryEnabled).toBe(false);
  });

  test('a failed write rejects and never reports the requested value as saved', async () => {
    updateFails = true;
    const ref: Record<string, unknown> = { noteMemoryEnabled: true };
    await expect(applyNoteMemoryEnabled(7, { noteMemoryEnabled: false }, ref)).rejects.toThrow(
      'db down',
    );
    expect(ref.noteMemoryEnabled).toBe(true);
  });

  test('without the field nothing is written and the default shows', async () => {
    const ref: Record<string, unknown> = {};
    await applyNoteMemoryEnabled(7, {}, ref);
    expect(updates).toHaveLength(0);
    expect(ref.noteMemoryEnabled).toBe(true);
  });
});

describe('reading the setting', () => {
  test('a row without the column (or no row) reads as on', () => {
    expect(noteMemoryEnabledOf(null)).toBe(true);
    expect(noteMemoryEnabledOf({ id: 1 })).toBe(true);
    expect(noteMemoryEnabledOf({ noteMemoryEnabled: false })).toBe(false);
  });

  test("reads the request workspace's row explicitly", async () => {
    settingsRow = { noteMemoryEnabled: false };
    expect(await runInWorkspace(4, () => isNoteMemoryEnabled())).toBe(false);
    expect(await isNoteMemoryEnabled()).toBe(false);
    expect(finds).toEqual([{ where: { workspaceId: 4 } }, { where: { workspaceId: null } }]);
  });

  test('no row means on; an unreadable setting means off', async () => {
    expect(await isNoteMemoryEnabled()).toBe(true);
    findFails = true;
    expect(await isNoteMemoryEnabled()).toBe(false);
  });
});
