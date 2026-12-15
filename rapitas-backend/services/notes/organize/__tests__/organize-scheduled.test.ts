/**
 * organize-scheduled.test
 *
 * nav78 §4.3 completion conditions 1–3 for the scheduled step of the hourly
 * notes job, over the in-memory database with an injected clock:
 *
 * 1. Thinning — no run (and no record) within 24 hours of the startedAt of
 *    the last succeeded / partial scheduled run, exactly 24 hours included;
 *    a run on the first tick past it; a failed scheduled run is retried on
 *    the next tick, and three failed ones started less than 24 hours ago
 *    stop further tries until the oldest leaves the window (exactly 24 hours
 *    after its start); manual runs count for nothing.
 * 2. Setting off — no settings row, a row without the column, or `false`:
 *    no run and no record.
 * 3. Concurrency — a manual run in progress makes the tick skip the
 *    workspace with no record; a scheduled run in progress refuses a manual
 *    one with organize_running. The competing request is sent only once the
 *    run in progress has reached its namer (holdNamer), and the namer is
 *    released in `finally`.
 *
 * mock.module is process-global — run this file with --isolate.
 */
import { describe, it, expect, mock, beforeEach } from 'bun:test';
import type { Stage1Db } from '../../../../tests/helpers/notes-stage1-db';

let db: Stage1Db;
const prismaProxy = new Proxy({}, { get: (_t, key) => db.prisma[key as string] });
mock.module('../../../../config/database', () => ({
  prisma: prismaProxy,
  ensureDatabaseConnection: async () => {},
}));
mock.module('../../../../utils/ai-client', () => ({
  sendAIMessage: async () => {
    throw new Error('no model in tests');
  },
}));

const { lineNotes, organizeDb, fixedNamer } =
  await import('../../../../tests/helpers/notes-organize-fixture');
const { hookedDb } = await import('./organize-test-harness');
const { runScheduledNoteOrganize, scheduledRunDecision } = await import('../organize-scheduled');
const { organizeNotesNow } = await import('../organize-run');
const { OrganizeRunningError, tryStartOrganize } = await import('../organize-guard');
const { runNotesJobsOnce } = await import('../../jobs/notes-jobs');

type Row = Record<string, unknown>;
const HOUR = 60 * 60 * 1000;
const T0 = Date.parse('2026-12-01T00:00:00Z');
let nowMs = T0;
const now = () => new Date(nowMs);
const at = (hours: number) => new Date(T0 + hours * HOUR);

/** Runs of the trigger in the NULL partition, oldest first. */
const runsOf = (trigger: string, workspaceId: number | null = null): Row[] =>
  db.rows('noteOrganizeRun').filter((r) => r.trigger === trigger && r.workspaceId === workspaceId);

/** One hourly tick of the scheduled step at `hours` after T0. */
async function tickAt(hours: number, client: unknown = db.prisma) {
  nowMs = T0 + hours * HOUR;
  return runScheduledNoteOrganize(client as never, { now, nameFolder: fixedNamer() });
}

function seed(
  settings: Row[] = [{ id: 1, workspaceId: null, noteOrganizeScheduledEnabled: true }],
) {
  db = organizeDb({
    notes: [
      ...lineNotes('G', 3),
      ...lineNotes('G', 3, { prefix: 'W', offset: 10, extra: { workspaceId: 2 } }),
    ],
    extra: { userSettings: settings },
  });
}

/** A record seeded as if an earlier run wrote it. */
function pastRun(trigger: string, status: string, startedAt: Date, extra: Row = {}): void {
  db.rows('noteOrganizeRun').push({
    id: 1000 + db.rows('noteOrganizeRun').length,
    workspaceId: null,
    trigger,
    status,
    movedCount: 0,
    createdFolders: 0,
    skippedCount: 0,
    failedCount: 0,
    deferredCount: 0,
    deferredReasons: '{}',
    errorSummary: status === 'failed' ? 'plan_failed=Error' : null,
    startedAt,
    finishedAt: status === 'running' ? null : startedAt,
    ...extra,
  });
}

/**
 * A namer that stops the run in progress (guard held) until opened, and says
 * when the run has reached it — the point a competing request must wait for.
 */
function holdNamer() {
  let open: () => void = () => {};
  let arrive: () => void = () => {};
  const gate = new Promise<void>((r) => (open = r));
  const reached = new Promise<void>((r) => (arrive = r));
  const namer = async () => {
    arrive();
    await gate;
    return 'G系統';
  };
  return { namer, reached, open };
}

beforeEach(() => {
  nowMs = T0;
  seed();
});

describe('§4.3-1 thinning', () => {
  it('runs once, skips every tick within 24 hours (exactly 24 included), and runs on the first tick past them', async () => {
    expect((await tickAt(0)).get(null)).toBe('ran');
    expect(runsOf('scheduled')).toHaveLength(1);
    expect(runsOf('scheduled')[0]).toMatchObject({ status: 'succeeded', movedCount: 3 });
    for (let h = 1; h <= 24; h += 1) {
      expect([h, (await tickAt(h)).get(null)]).toEqual([h, 'throttled']);
    }
    expect(runsOf('scheduled')).toHaveLength(1);
    expect((await tickAt(25)).get(null)).toBe('ran');
    expect(runsOf('scheduled')).toHaveLength(2);
    expect(runsOf('scheduled')[1].startedAt).toEqual(at(25));
  });

  it('holds 1ms before and at exactly 24 hours after a succeeded / partial run and runs just past it', async () => {
    for (const status of ['succeeded', 'partial']) {
      seed();
      pastRun('scheduled', status, at(-24));
      nowMs = T0 - 1;
      const before = (await runScheduledNoteOrganize(db.prisma as never, { now })).get(null);
      expect([status, before]).toEqual([status, 'throttled']);
      expect(runsOf('scheduled')).toHaveLength(1);
      expect([status, (await tickAt(0)).get(null)]).toEqual([status, 'throttled']);
      expect(runsOf('scheduled')).toHaveLength(1);
      nowMs = T0 + 1;
      const outcome = (await runScheduledNoteOrganize(db.prisma as never, { now })).get(null);
      expect([status, outcome]).toEqual([status, 'ran']);
      expect(runsOf('scheduled')).toHaveLength(2);
    }
  });

  it('counts the 24 hours from startedAt, not finishedAt', async () => {
    // Started 24.5 hours ago, finished 23 hours ago: the start is past the window.
    pastRun('scheduled', 'succeeded', at(-24.5), { finishedAt: at(-23) });
    expect((await tickAt(0)).get(null)).toBe('ran');
    seed();
    // Started 23.5 hours ago, finished just now: held until 24 hours after the start.
    pastRun('scheduled', 'partial', at(-23.5), { finishedAt: at(0) });
    expect((await tickAt(0)).get(null)).toBe('throttled');
    expect((await tickAt(0.5)).get(null)).toBe('throttled');
    expect((await tickAt(1)).get(null)).toBe('ran');
    // Failures count by startedAt too: one started outside the window, though it ended inside.
    seed();
    pastRun('scheduled', 'failed', at(-24.5), { finishedAt: at(-23) });
    pastRun('scheduled', 'failed', at(-2));
    pastRun('scheduled', 'failed', at(-1));
    expect((await tickAt(0)).get(null)).toBe('ran');
  });

  it('judges a run it is handed by startedAt, whatever its finishedAt', () => {
    // The query above already drops runs started before the window; the judgement must agree on its own.
    const row = (status: string, start: number, end: number) => ({
      status,
      startedAt: at(start),
      finishedAt: at(end),
    });
    expect(scheduledRunDecision([row('succeeded', -25, -1)], at(0))).toBe('run');
    expect(scheduledRunDecision([row('partial', -24, -24)], at(0))).toBe('throttled');
    const failures = [row('failed', -24, -1), row('failed', -2, -2), row('failed', -1, -1)];
    expect(scheduledRunDecision(failures, at(0))).toBe('run');
    expect(scheduledRunDecision(failures, at(-0.5))).toBe('failure_limit');
  });

  it('counts a partial scheduled run as the start of the 24 hours', async () => {
    pastRun('scheduled', 'partial', at(-23));
    expect((await tickAt(0)).get(null)).toBe('throttled');
    expect((await tickAt(1)).get(null)).toBe('throttled');
    expect(runsOf('scheduled')).toHaveLength(1);
    expect((await tickAt(2)).get(null)).toBe('ran');
  });

  it('retries a failed run on the next tick and stops after three failures within 24 hours', async () => {
    let failing = true;
    const flaky = hookedDb(db, {
      note: {
        findMany: async (args, next) => {
          if (failing) throw new Error('snapshot down');
          return next(args);
        },
      },
    });
    for (const h of [0, 1, 2]) await tickAt(h, flaky);
    expect(runsOf('scheduled').map((r) => r.status)).toEqual(['failed', 'failed', 'failed']);
    for (let h = 3; h <= 23; h += 1) {
      expect([h, (await tickAt(h, flaky)).get(null)]).toEqual([h, 'failure_limit']);
    }
    expect(runsOf('scheduled')).toHaveLength(3);
    // 24 hours after the oldest failure it leaves the window: one more try.
    failing = false;
    expect((await tickAt(24, flaky)).get(null)).toBe('ran');
    expect(runsOf('scheduled').map((r) => r.status)).toEqual([
      'failed',
      'failed',
      'failed',
      'succeeded',
    ]);
    // A success starts the 24 hours again.
    expect((await tickAt(25, flaky)).get(null)).toBe('throttled');
  });

  it('drops the oldest failure out of the count exactly 24 hours after its start', async () => {
    pastRun('scheduled', 'failed', at(-24));
    pastRun('scheduled', 'failed', at(-2));
    pastRun('scheduled', 'failed', at(-1));
    nowMs = T0 - 1;
    expect((await runScheduledNoteOrganize(db.prisma as never, { now })).get(null)).toBe(
      'failure_limit',
    );
    expect(runsOf('scheduled')).toHaveLength(3);
    expect((await tickAt(0)).get(null)).toBe('ran');
    expect(runsOf('scheduled')).toHaveLength(4);
  });

  it('keeps trying hourly while fewer than three failed runs are in the window', async () => {
    pastRun('scheduled', 'failed', at(-1));
    pastRun('scheduled', 'failed', at(-30)); // outside the window
    pastRun('scheduled', 'failed', at(-25));
    expect((await tickAt(0)).get(null)).toBe('ran');
  });

  it('reads a scheduled run left running over an hour as failed, and a fresh one as neither', async () => {
    pastRun('scheduled', 'failed', at(-3));
    pastRun('scheduled', 'failed', at(-2));
    pastRun('scheduled', 'running', at(-0.5));
    expect((await tickAt(0)).get(null)).toBe('ran');
    seed();
    pastRun('scheduled', 'failed', at(-3));
    pastRun('scheduled', 'failed', at(-2));
    pastRun('scheduled', 'running', at(-1.5));
    expect((await tickAt(0)).get(null)).toBe('failure_limit');
    expect(runsOf('scheduled')).toHaveLength(3);
  });

  it('ignores manual runs for both the 24 hours and the failure count', async () => {
    pastRun('manual', 'succeeded', at(-1));
    pastRun('manual', 'failed', at(-4));
    pastRun('manual', 'failed', at(-3));
    pastRun('manual', 'failed', at(-2));
    expect((await tickAt(0)).get(null)).toBe('ran');
    // A manual run after the scheduled one does not move the next scheduled run.
    pastRun('manual', 'succeeded', at(12));
    expect((await tickAt(24)).get(null)).toBe('throttled');
    expect((await tickAt(25)).get(null)).toBe('ran');
    expect(runsOf('scheduled')).toHaveLength(2);
  });

  it('thins each workspace by its own records', async () => {
    seed([
      { id: 1, workspaceId: null, noteOrganizeScheduledEnabled: true },
      { id: 2, workspaceId: 2, noteOrganizeScheduledEnabled: true },
    ]);
    pastRun('scheduled', 'succeeded', at(-1));
    const outcomes = await tickAt(0);
    expect(outcomes.get(null)).toBe('throttled');
    expect(outcomes.get(2)).toBe('ran');
    expect(runsOf('scheduled', 2)).toHaveLength(1);
    expect(db.rows('note').filter((n) => n.workspaceId === 2 && n.folderId !== null)).toHaveLength(
      3,
    );
  });
});

describe('§4.3-2 setting off', () => {
  it.each([
    ['no settings row', []],
    ['a row without the column (client not regenerated)', [{ id: 1, workspaceId: null }]],
    ['the column false', [{ id: 1, workspaceId: null, noteOrganizeScheduledEnabled: false }]],
  ])('does not run with %s and writes no record', async (_label, settings) => {
    seed(settings as Row[]);
    const before = db.rows('note').map((n) => n.folderId);
    for (const h of [0, 1, 25]) await tickAt(h);
    expect(db.rows('noteOrganizeRun')).toEqual([]);
    expect(db.rows('note').map((n) => n.folderId)).toEqual(before);
  });

  it('runs only the workspace that turned it on', async () => {
    seed([
      { id: 1, workspaceId: null, noteOrganizeScheduledEnabled: false },
      { id: 2, workspaceId: 2, noteOrganizeScheduledEnabled: true },
    ]);
    const outcomes = await tickAt(0);
    expect(outcomes.get(null)).toBe('disabled');
    expect(outcomes.get(2)).toBe('ran');
    expect(db.rows('noteOrganizeRun').map((r) => [r.workspaceId, r.trigger])).toEqual([
      [2, 'scheduled'],
    ]);
    expect(db.rows('note').filter((n) => n.workspaceId === null && n.folderId !== null)).toEqual(
      [],
    );
  });

  it('reads a setting it cannot read as off', async () => {
    const broken = hookedDb(db, {
      userSettings: {
        findFirst: async () => {
          throw new Error('db down');
        },
      },
    });
    expect((await tickAt(0, broken)).get(null)).toBe('disabled');
    expect(db.rows('noteOrganizeRun')).toEqual([]);
  });
});

describe('§4.3-3 concurrency (the guard shared with the manual run)', () => {
  it('skips a workspace whose manual run is in progress, with no record', async () => {
    const hold = holdNamer();
    const manual = organizeNotesNow(db.prisma as never, { nameFolder: hold.namer });
    try {
      await hold.reached;
      expect((await tickAt(0)).get(null)).toBe('running');
      expect(runsOf('scheduled')).toEqual([]);
    } finally {
      hold.open();
    }
    await manual;
    expect(runsOf('manual')).toHaveLength(1);
    // The manual run does not thin the next tick.
    expect((await tickAt(1)).get(null)).toBe('ran');
  });

  it('skips a workspace while the guard is held, and runs once it is released', async () => {
    const release = tryStartOrganize(null)!;
    expect((await tickAt(0)).get(null)).toBe('running');
    expect(db.rows('noteOrganizeRun')).toEqual([]);
    release();
    expect((await tickAt(1)).get(null)).toBe('ran');
  });

  it('refuses a manual run while a scheduled run is in progress', async () => {
    const hold = holdNamer();
    nowMs = T0;
    const scheduled = runScheduledNoteOrganize(db.prisma as never, { now, nameFolder: hold.namer });
    try {
      await hold.reached;
      await expect(organizeNotesNow(db.prisma as never)).rejects.toBeInstanceOf(
        OrganizeRunningError,
      );
    } finally {
      hold.open();
    }
    expect((await scheduled).get(null)).toBe('ran');
    expect(db.rows('noteOrganizeRun').map((r) => r.trigger)).toEqual(['scheduled']);
  });
});

describe('the step in the hourly notes job', () => {
  it('runs as a step of runNotesJobsOnce', async () => {
    await runNotesJobsOnce(db.prisma as never, { now, nameFolder: fixedNamer() });
    expect(runsOf('scheduled')).toHaveLength(1);
    expect(runsOf('scheduled')[0]).toMatchObject({ status: 'succeeded', startedAt: at(0) });
  });

  it('keeps going to the next workspace when one workspace throws', async () => {
    seed([
      { id: 1, workspaceId: 2, noteOrganizeScheduledEnabled: true },
      { id: 2, workspaceId: null, noteOrganizeScheduledEnabled: true },
    ]);
    const partlyBroken = hookedDb(db, {
      noteOrganizeRun: {
        findMany: async (args, next) => {
          if ((args.where as Row).workspaceId === 2) throw new Error('ws 2 down');
          return next(args);
        },
      },
    });
    const outcomes = await tickAt(0, partlyBroken);
    expect(outcomes.get(2)).toBe('error');
    expect(outcomes.get(null)).toBe('ran');
    expect(runsOf('scheduled')).toHaveLength(1);
  });
});
