/**
 * code-change-segment.sqlite.test
 *
 * A segment stopped before its agent started must never remove a code-change
 * record that another segment of the same execution saved after this one wrote
 * its start marker (real SQLite, segment API called in the racing order).
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { beginCodeChangeSegment, closeCodeChangeSegment } from './code-change-segment';
import { db, disposeHarness, readCodeChange, seed } from './code-change-record.test-harness';

afterAll(disposeHarness);

type Prisma = Parameters<typeof beginCodeChangeSegment>[0];
const prisma = db as unknown as Prisma;

/** A segment whose own start record was lost, closing after the other one began. */
const closeLateSegment = (id: number, changedFiles: string[]) =>
  closeCodeChangeSegment(
    prisma,
    id,
    { previous: null, incomplete: false, markerWritten: false },
    { ran: true, changedFiles, logSequence: -1 },
  );

/** Another process saving a closed record directly into the column. */
const saveClosedRecord = async (id: number, changedFiles: string[]) => {
  const record = { type: 'code_change', version: 1, changedFiles, changedFileCount: 0 };
  const closed = { ...record, incomplete: false, open: false, logSequence: -1 };
  await db.agentExecution.update({
    where: { id },
    data: { artifacts: JSON.stringify([{ ...closed, executionTimeMs: null }]) },
  });
};

const read = async (id: number) =>
  readCodeChange(await db.agentExecution.findUniqueOrThrow({ where: { id } }));

describe('a stop before execute keeps records saved by other segments', () => {
  test.each([
    ['a delayed first-segment cleanup saves 1 file', closeLateSegment, ['a.ts'], 1],
    ['a delayed first-segment cleanup saves 2 files', closeLateSegment, ['a.ts', 'b.ts'], 2],
    ['another process saves a closed record with 1 file', saveClosedRecord, ['a.ts'], 1],
    [
      'another process saves a closed record with 3 files',
      saveClosedRecord,
      ['a.ts', 'b.ts', 'c.ts'],
      3,
    ],
  ] as const)(
    '%s',
    async (_label, otherWrite, files, count) => {
      const { id } = await seed();
      const segment = await beginCodeChangeSegment(prisma, id, true);
      expect(segment.markerWritten).toBe(true);
      await otherWrite(id, [...files]);
      await closeCodeChangeSegment(prisma, id, segment, {
        ran: false,
        changedFiles: null,
        logSequence: -1,
      });
      expect(await read(id)).toEqual({ kind: 'changed', changedFileCount: count });
    },
    60_000,
  );

  test('a stopped first run with nothing else removes only its own marker', async () => {
    const { id } = await seed();
    const segment = await beginCodeChangeSegment(prisma, id, true);
    await closeCodeChangeSegment(prisma, id, segment, {
      ran: false,
      changedFiles: null,
      logSequence: -1,
    });
    const row = await db.agentExecution.findUniqueOrThrow({ where: { id } });
    expect(row.artifacts).toBeNull();
    expect(readCodeChange(row)).toEqual({ kind: 'unknown' });
  }, 60_000);
});
