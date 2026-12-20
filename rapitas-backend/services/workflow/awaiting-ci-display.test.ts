/**
 * awaiting-ci-display.test
 *
 * The display-only merge-wait judgement (task 2074): the scenes of the task's table, the theme
 * state that makes a hold read as a stop, and that readTaskAwaitingCi keeps its answers.
 */
import { describe, expect, test } from 'bun:test';
import { readDisplayMergeWait, listDisplayAwaitingCi } from './awaiting-ci-display';
import { readTaskAwaitingCi } from './awaiting-ci-lookup';

const REQUIRED = 'verify_awaiting_required_merge';
const PASSED = 'verify_passed_awaiting_ci';
const HELD = 'auto_merge_held';

interface Row {
  cause: string;
  metadata?: string | null;
}
interface Options {
  /** Transition rows per task, oldest first. */
  rows?: Record<number, Row[]>;
  run?: { enabled: boolean; status: string } | null;
  themeId?: number | null;
  halted?: boolean;
  failTheme?: boolean;
  failTask?: number;
  parked?: number[];
}

const hold = (reason: string): Row => ({ cause: HELD, metadata: JSON.stringify({ reason }) });
const OFF = hold('auto_run_off:disabled');

function fakeDb(opts: Options = {}) {
  const db = {
    task: {
      findUnique: async ({ where }: { where: { id: number } }) => {
        if (opts.failTask === where.id) throw new Error('db down');
        return {
          status: 'in-progress',
          workflowStatus: 'verify_done',
          haltReason: opts.halted ? 'x' : null,
          themeId: opts.themeId === undefined ? 1 : opts.themeId,
        };
      },
      findMany: async () =>
        (opts.parked ?? []).map((id) => ({ id, title: `task ${id}`, updatedAt: new Date(0) })),
    },
    workflowTransition: {
      findFirst: async ({
        where,
      }: {
        where: { taskId: number; NOT?: { cause: { in: string[] } } };
      }) => {
        const skipped = where.NOT?.cause.in ?? [];
        const rows = opts.rows?.[where.taskId] ?? [];
        return [...rows].reverse().find((r) => !skipped.includes(r.cause)) ?? null;
      },
    },
    themeAutoRun: {
      findFirst: async () => {
        if (opts.failTheme) throw new Error('db down');
        return opts.run === undefined ? { enabled: false, status: 'idle' } : opts.run;
      },
    },
  };
  return db as unknown as NonNullable<Parameters<typeof readDisplayMergeWait>[1]>;
}

const read = (rows: Row[], opts: Options = {}) =>
  readDisplayMergeWait(5, fakeDb({ ...opts, rows: { 5: rows } }));

describe('readDisplayMergeWait — scenes', () => {
  test('scene 1 is a CI wait', async () => {
    expect(await read([{ cause: REQUIRED }])).toEqual({ cause: REQUIRED, autoRunOff: false });
  });

  test('scene 2 is a CI wait', async () => {
    expect(await read([{ cause: PASSED }])).toEqual({ cause: PASSED, autoRunOff: false });
  });

  test('scene 3 is a stop', async () => {
    expect(await read([{ cause: PASSED }, OFF])).toEqual({ cause: HELD, autoRunOff: true });
  });

  test('scene 4 keeps the old answer', async () => {
    expect(await read([{ cause: PASSED }, hold('review_hold')])).toBeNull();
    expect(await read([{ cause: REQUIRED }, hold('review_hold')])).toEqual({
      cause: REQUIRED,
      autoRunOff: false,
    });
  });

  test('a halted task is not listed', async () => {
    expect(await read([{ cause: PASSED }, OFF], { halted: true })).toBeNull();
  });
});

describe('readDisplayMergeWait — boundaries', () => {
  test('treats broken hold metadata as another reason', async () => {
    for (const metadata of [null, '', '{', 'null', '{}', '{"reason":3}']) {
      expect(await read([{ cause: PASSED }, { cause: HELD, metadata }])).toBeNull();
    }
  });

  test('matches only the auto_run_off: prefix', async () => {
    for (const reason of ['auto_run_off', 'AUTO_RUN_OFF:disabled', 'x auto_run_off:disabled']) {
      expect(await read([{ cause: PASSED }, hold(reason)])).toBeNull();
    }
  });

  test('skips record-only rows after a hold', async () => {
    const rows = [
      { cause: PASSED },
      OFF,
      { cause: 'auto_merge_cancelled_rerun' },
      { cause: 'solo_wait_started' },
    ];
    expect((await read(rows))?.autoRunOff).toBe(true);
  });

  test('reads a stale hold as a CI wait after resume', async () => {
    const result = await read([{ cause: PASSED }, OFF], {
      run: { enabled: true, status: 'running' },
    });
    expect(result).toEqual({ cause: HELD, autoRunOff: false });
  });

  test('does not report a stop for idle or missing auto-run row', async () => {
    for (const run of [{ enabled: true, status: 'idle' }, null]) {
      expect((await read([OFF], { run }))?.autoRunOff).toBe(false);
    }
    expect((await read([OFF], { themeId: null }))?.autoRunOff).toBe(false);
  });

  test('reports a stop for paused, stopping and disabled', async () => {
    for (const run of [
      { enabled: true, status: 'paused' },
      { enabled: true, status: 'stopping' },
      { enabled: false, status: 'running' },
    ]) {
      expect((await read([OFF], { run }))?.autoRunOff).toBe(true);
    }
  });

  test('falls back to a CI wait when the theme read fails', async () => {
    expect(await read([OFF], { failTheme: true })).toEqual({ cause: HELD, autoRunOff: false });
  });
});

describe('listDisplayAwaitingCi', () => {
  test('returns nothing when no task waits', async () => {
    expect(await listDisplayAwaitingCi(1, fakeDb({ parked: [] }))).toEqual([]);
    expect(await listDisplayAwaitingCi(1, fakeDb({ parked: [5] }))).toEqual([]);
  });

  test('drops only the task whose read fails', async () => {
    const db = fakeDb({
      parked: [5, 6],
      failTask: 5,
      rows: { 5: [{ cause: PASSED }], 6: [{ cause: PASSED }] },
    });
    expect((await listDisplayAwaitingCi(1, db)).map((e) => e.taskId)).toEqual([6]);
  });
});

describe('readTaskAwaitingCi is unchanged by the display judgement', () => {
  test.each([
    ['scene 1', [{ cause: REQUIRED }], true],
    ['scene 2', [{ cause: PASSED }], false],
    ['scene 3', [{ cause: PASSED }, OFF], false],
    ['scene 3 over the required hold', [{ cause: REQUIRED }, OFF], true],
    ['scene 4', [{ cause: PASSED }, hold('review_hold')], false],
    ['scene 4 over the required hold', [{ cause: REQUIRED }, hold('review_hold')], true],
  ])('%s', async (_name, rows, expected) => {
    const db = fakeDb({ rows: { 5: rows as Row[] } });
    expect(await readTaskAwaitingCi(5, db)).toBe(expected as boolean);
  });
});
