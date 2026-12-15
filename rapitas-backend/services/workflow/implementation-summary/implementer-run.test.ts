/**
 * implementer-run.test
 *
 * Whether an implementer ever ran, from the transition record or the execution
 * rows. The database and the workflow-disabled flag are injected.
 */
import { describe, expect, mock, test } from 'bun:test';
import { readImplementerRuns, type ImplementerRunDb } from './implementer-run';

const NOW = new Date('2026-12-03T12:00:00.000Z');
const at = (time: string) => new Date(`2026-12-03T${time}.000Z`);

type Row = {
  startedAt: Date | null;
  completedAt: Date | null;
  createdAt: Date;
  session: { mode: string | null };
};

const row = (mode: string | null, over: Partial<Row> = {}): Row => ({
  startedAt: at('11:00:00'),
  completedAt: at('11:10:00'),
  createdAt: at('10:59:00'),
  session: { mode },
  ...over,
});

function db(transition: boolean, rows: Row[]) {
  const findFirst = mock(async (_args: unknown) => (transition ? { id: 1 } : null));
  const findMany = mock(async (_args: unknown) => rows);
  return {
    client: {
      workflowTransition: { findFirst },
      agentExecution: { findMany },
    } as unknown as ImplementerRunDb,
    findFirst,
    findMany,
  };
}

const read = (client: ImplementerRunDb, disabled: () => Promise<boolean> = async () => false) =>
  readImplementerRuns(9, client, disabled, () => NOW);

describe('readImplementerRuns', () => {
  test('the transition record alone means it ran', async () => {
    const fake = db(true, []);
    expect(await read(fake.client)).toEqual({ ran: true, windows: [] });
    expect(fake.findFirst.mock.calls[0]?.[0]).toMatchObject({
      where: { taskId: 9, cause: 'phase_completed:implementer' },
    });
  });

  test('a failed implementer execution without a transition record counts', async () => {
    const fake = db(false, [row('workflow-implementer')]);
    expect(await read(fake.client)).toEqual({
      ran: true,
      windows: [{ start: at('11:00:00'), end: at('11:10:00') }],
    });
    // The jury's cost rows are not runs.
    expect(fake.findMany.mock.calls[0]?.[0]).toMatchObject({
      where: { command: { not: 'adversarial-review' }, session: { config: { taskId: 9 } } },
    });
  });

  test('research and planning runs only do not count', async () => {
    const fake = db(false, [row('workflow-researcher'), row('workflow-planner')]);
    expect(await read(fake.client, async () => true)).toEqual({ ran: false, windows: [] });
  });

  test('a run with no mode counts only when the workflow is disabled', async () => {
    const fake = db(false, [row(null)]);
    expect((await read(fake.client, async () => true)).ran).toBe(true);
    expect(await read(fake.client, async () => false)).toEqual({ ran: false, windows: [] });
  });

  test('a non-workflow mode counts when disabled, a research tag does not', async () => {
    expect((await read(db(false, [row('manual')]).client, async () => true)).ran).toBe(true);
    expect((await read(db(false, [row('workflow-researcher')]).client, async () => true)).ran).toBe(
      false,
    );
  });

  test('collects every run, with createdAt and now filling missing ends', async () => {
    const rows = [
      row('workflow-implementer'),
      row('workflow-implementer', { startedAt: null, completedAt: null }),
    ];
    expect((await read(db(false, rows).client)).windows).toEqual([
      { start: at('11:00:00'), end: at('11:10:00') },
      { start: at('10:59:00'), end: NOW },
    ]);
  });

  test('an unreadable disabled flag is unknown unless another source already hit', async () => {
    const broken = () => Promise.reject(new Error('db'));
    expect((await read(db(false, [row(null)]).client, broken)).ran).toBeNull();
    expect((await read(db(true, [row(null)]).client, broken)).ran).toBe(true);
    expect((await read(db(false, [row('workflow-implementer')]).client, broken)).ran).toBe(true);
  });

  test('a failing read is passed to the caller', async () => {
    const client = {
      workflowTransition: { findFirst: () => Promise.reject(new Error('db down')) },
      agentExecution: { findMany: async () => [] },
    } as unknown as ImplementerRunDb;
    await expect(read(client)).rejects.toThrow('db down');
  });
});
