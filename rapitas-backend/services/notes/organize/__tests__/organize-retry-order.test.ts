/**
 * organize-retry-order.test
 *
 * nav78 §3.5 進め方2 後半 (review stage2-A fix 1): moves with a failure
 * history are tried fewest failures first, per note. A group whose seed has a
 * history is still started seed first, but its other notes with a history
 * are not pulled forward with it: each waits for its own failCount's turn,
 * so a note that failed three times does not use the 20-try budget before a
 * move that failed twice.
 *
 * mock.module is process-global — run this file with --isolate.
 */
import { describe, it, expect, mock } from 'bun:test';
import type { Stage1Db } from '../../../../tests/helpers/notes-stage1-db';

let db: Stage1Db;
const prismaProxy = new Proxy({}, { get: (_t, key) => db.prisma[key as string] });
mock.module('../../../../config/database', () => ({
  prisma: prismaProxy,
  ensureDatabaseConnection: async () => {},
}));

const { lineNotes, organizeDb } = await import('../../../../tests/helpers/notes-organize-fixture');
const { organize, lastRun, reasons, inFolder, folderNamed, hookedDb } =
  await import('./organize-test-harness');

type Row = Record<string, unknown>;
const ids = (prefix: string, from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => `${prefix}${String(from + i).padStart(3, '0')}`);

describe('the second half goes by each note’s own failCount', () => {
  it('tries the seed (1), its 1-failure member, the 2-failure moves, and leaves the 3-failure member', async () => {
    db = organizeDb({
      folders: [{ id: 1, name: 'A' }],
      notes: [
        ...lineNotes('A', 3, { prefix: 'HA', extra: { folderId: 1 } }),
        ...lineNotes('A', 18, { offset: 10 }),
        ...lineNotes('G', 3, { offset: 40 }),
      ],
      extra: {
        noteOrganizeCarryover: [
          ...ids('A', 1, 18).map((noteId) => ({ noteId, failCount: 2, runId: 0 })),
          { noteId: 'G001', failCount: 1, runId: 0 },
          { noteId: 'G002', failCount: 3, runId: 0 },
          { noteId: 'G003', failCount: 1, runId: 0 },
        ],
      },
    });
    const tried: string[] = [];
    const view = hookedDb(db, {
      note: {
        async updateMany(args, next) {
          const where = args.where as Row;
          if (typeof where.id === 'string' && 'folderId' in (args.data as Row)) {
            tried.push(where.id);
          }
          return next(args);
        },
      },
    });
    await organize(view);
    expect(tried).toEqual(['G001', 'G003', ...ids('A', 1, 18)]);
    expect(reasons(lastRun(db))).toEqual({ retry_cap: 1 });
    expect(db.find('note', { id: 'G002' })?.folderId).toBeNull();
    const g = folderNamed(db, 'G系統') as Row;
    expect(inFolder(db, g.id as number)).toEqual(['G001', 'G003']);
    expect(inFolder(db, 1)).toEqual([...ids('A', 1, 18), 'HA001', 'HA002', 'HA003'].sort());
  });
});
