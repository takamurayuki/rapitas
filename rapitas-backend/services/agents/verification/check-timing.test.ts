/**
 * check-timing
 *
 * Task 1804: per-check duration and concurrency of one self-verification are
 * collected, wired into the real verifier, and retrievable by runId.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test';

const events: Array<{ eventType: string; correlationId?: string; payload: unknown }> = [];
// Mirrors every value export of the module.
mock.module('../../memory/timeline', () => ({
  appendEvent: async (e: (typeof events)[number]) => {
    events.push(JSON.parse(JSON.stringify(e)));
  },
  deleteEvents: async () => 0,
  queryEvents: async (o: { correlationId?: string }) => ({
    events: events.filter((e) => e.correlationId === o.correlationId),
  }),
}));
// The wiring run passes a taskId; no test may reach a real database.
mock.module('../../../config/database', () => ({
  prisma: {
    task: { findUnique: async () => null },
    agentSession: { findMany: async () => [] },
  },
  ensureDatabaseConnection: async () => {},
}));
mock.module('./runtime-verification-stage', () => ({
  runRuntimeVerificationStage: async () => null,
}));

const timing = await import('./check-timing');
const slot = await import('./heavy-check-slot');
const { makeCatalogRepo, fakeGithubToken } = await import('./check-catalog/catalog-repo.fixture');
const { runAutomatedVerification } = await import('./automated-verifier');
const { recordJobStart, recordJobFinish } = await import('../../workflow/verification-job-store');
const { handleRunVerificationStatus } =
  await import('../../../routes/workflow/handlers/workflow-handlers-verification-status');

let now = 1_000;
const tick = (ms: number) => {
  now += ms;
};

/** A promise the test resolves by hand, to order overlapping work. */
function gate() {
  let open!: () => void;
  const wait = new Promise<void>((r) => (open = r));
  return { wait, open };
}

/** Run `fn` inside a fresh collector and return what was recorded. */
async function collect(fn: () => Promise<unknown>) {
  const log = timing.createCheckTimingLog();
  await timing.withCheckTimingLog(log, fn);
  return timing.snapshotCheckTiming(log);
}

beforeEach(() => {
  now = 1_000;
  slot.resetHeavyCheckSlotForTests();
  timing.setCheckTimingClockForTests(() => now);
});
afterAll(() => timing.setCheckTimingClockForTests(null));

describe('collection', () => {
  test('records duration and project, passing the value through', async () => {
    const report = await collect(async () => {
      expect(await timing.timeCheck('lint', async () => (tick(40), 7), { project: 'p' })).toBe(7);
      expect(timing.timeCheckSync('scope', () => (tick(5), null))).toBeNull();
    });
    expect(report.checks).toMatchObject([
      { check: 'lint', project: 'p', durationMs: 40, slotWaitMs: 0, concurrencyAtStart: 0 },
      { check: 'scope', durationMs: 5 },
    ]);
  });

  test('a throwing check is recorded and rethrown', async () => {
    const report = await collect(async () => {
      await expect(
        timing.timeCheck('test', async () => {
          tick(3);
          throw new Error('boom');
        }),
      ).rejects.toThrow('boom');
    });
    expect(report.checks).toMatchObject([{ check: 'test', durationMs: 3, threw: true }]);
  });

  test('without a collector the check just runs', async () => {
    expect(await timing.timeCheck('lint', async () => 1)).toBe(1);
    timing.openSlotWait('cmd').granted();
    const empty = timing.snapshotCheckTiming(timing.createCheckTimingLog());
    expect(empty).toEqual({ suite: null, checks: [], commands: [] });
  });

  test('two overlapping jobs do not mix records', async () => {
    const g = gate();
    const a = collect(() => timing.timeCheck('lint', () => g.wait));
    const b = collect(() => timing.timeCheck('format', async () => {}));
    g.open();
    expect((await a).checks.map((c) => c.check)).toEqual(['lint']);
    expect((await b).checks.map((c) => c.check)).toEqual(['format']);
  });

  test('an unfinished check is null, and long lists are capped', async () => {
    const log = timing.createCheckTimingLog();
    const g = gate();
    const pending = timing.withCheckTimingLog(log, () => timing.timeCheck('test', () => g.wait));
    expect(timing.snapshotCheckTiming(log).checks[0]).toMatchObject({
      durationMs: null,
      finishedAt: null,
    });
    g.open();
    await pending;
    const report = await collect(async () => {
      for (let i = 0; i <= 200; i++) timing.timeCheckSync('todos', () => i);
      timing.openSlotWait('x'.repeat(500)).granted();
    });
    expect(report.checks).toHaveLength(200);
    expect(report.commands[0]!.label).toHaveLength(120);
    expect(report.truncated).toBe(true);
  });
});

describe('concurrency', () => {
  test('counts overlapping suites, including ones without a collector', async () => {
    const g = gate();
    const log = timing.createCheckTimingLog();
    const first = timing.withCheckTimingLog(log, () =>
      timing.trackVerificationSuite(() => timing.timeCheck('test', () => g.wait)),
    );
    await timing.trackVerificationSuite(async () => {});
    tick(10);
    g.open();
    await first;
    const report = timing.snapshotCheckTiming(log);
    expect(report.suite).toMatchObject({
      durationMs: 10,
      concurrencyAtStart: 1,
      maxConcurrency: 2,
    });
    expect(report.checks[0]).toMatchObject({ concurrencyAtStart: 1, maxConcurrency: 2 });
    const after = await collect(() => timing.trackVerificationSuite(async () => {}));
    expect(after.suite).toMatchObject({ concurrencyAtStart: 1, maxConcurrency: 1 });
  });
});

describe('failure and absence', () => {
  test('a throwing suite stops counting as running', async () => {
    await expect(
      timing.trackVerificationSuite(async () => {
        throw new Error('gate crashed');
      }),
    ).rejects.toThrow('gate crashed');
    const next = await collect(() => timing.trackVerificationSuite(async () => {}));
    expect(next.suite).toMatchObject({ concurrencyAtStart: 1, maxConcurrency: 1 });
  });

  test('a job saved without a breakdown returns none', async () => {
    await recordJobStart(8, 'old', 'f', { operation: 'o', worktreePath: 'w', revision: null });
    await recordJobFinish(8, 'old', { status: 'completed' });
    const res = await handleRunVerificationStatus({
      params: { taskId: '8', runId: 'old' },
      set: {},
    });
    expect(res).toMatchObject({ status: 'completed' });
    expect((res as { checkTiming?: unknown }).checkTiming).toBeUndefined();
  });
});

describe('heavy slot', () => {
  test('wait and run time go to the check that waited, not the holder', async () => {
    const release = await slot.acquireHeavyCheckSlot('other');
    const log = timing.createCheckTimingLog();
    const pending = timing.withCheckTimingLog(log, () =>
      timing.timeCheck('typecheck', () =>
        slot.withHeavyCheckSlot('tsc', async () => void tick(20)),
      ),
    );
    tick(100);
    release();
    await pending;
    const report = timing.snapshotCheckTiming(log);
    expect(report.checks[0]).toMatchObject({ durationMs: 120, slotWaitMs: 100 });
    expect(report.commands).toEqual([{ check: 'typecheck', label: 'tsc', waitMs: 100, runMs: 20 }]);
  });

  test('parallel commands never count more wait than the check lasted', async () => {
    const release = await slot.acquireHeavyCheckSlot('other');
    const pending = collect(() =>
      timing.timeCheck('generated-sync', () =>
        Promise.all(['a', 'b'].map((l) => slot.withHeavyCheckSlot(l, async () => void tick(10)))),
      ),
    );
    tick(50);
    release();
    const report = await pending;
    expect(report.checks[0]).toMatchObject({ durationMs: 70, slotWaitMs: 50 });
    expect(report.commands.map((c) => c.waitMs)).toEqual([50, 60]);
  });

  test('a fail-open grant ends the wait; a release after the check is ignored', async () => {
    const holder = await slot.acquireHeavyCheckSlot('other');
    let expire!: () => void;
    let late!: () => void;
    const report = await collect(async () => {
      const pending = timing.timeCheck('lint', async () => {
        late = await slot.acquireHeavyCheckSlot('eslint', {
          schedule: (fn) => ((expire = fn), () => {}),
        });
      });
      tick(30);
      expire();
      await pending;
      tick(500);
      late();
    });
    holder();
    expect(report.checks[0]).toMatchObject({ slotWaitMs: 30 });
    expect(report.commands).toMatchObject([{ waitMs: 30, runMs: null }]);
  });
});

describe('wiring and retrieval', () => {
  let repo: ReturnType<typeof makeCatalogRepo>;
  beforeAll(() => {
    repo = makeCatalogRepo({ 'rapitas-backend/package.json': '{"name":"b"}\n' });
    repo.write('rapitas-backend/services/c.ts', 'export const c = 1;\n');
  }, 120_000);
  afterAll(() => repo?.cleanup());

  test('a real run records every check, in order, without changing verdicts', async () => {
    timing.setCheckTimingClockForTests(null);
    repo.write(
      'rapitas-backend/services/d.ts',
      `export const d = '${fakeGithubToken()}';
`,
    );
    const run = () =>
      runAutomatedVerification(repo.dir, {
        taskId: 1,
        planContent: '| `rapitas-backend/services/c.ts` | new |',
        acceptanceCriteria: ['c を追加する'],
      });
    let measured!: Awaited<ReturnType<typeof run>>;
    const report = await collect(async () => (measured = await run()));
    const verdicts = (r: typeof measured) => r.checks.map((c) => [c.name, c.ran, c.ok]);
    // Recording order is execution order.
    expect(report.checks.map((c) => c.check).join(' ')).toBe(
      'changed-files scope tamper schema-change lint format typecheck test coverage red-state ' +
        'generated-sync file-size generated-sync import-graph docs-drift todos secret ' +
        'attribution docs-only docs-style gitleaks sqlite-compat acceptance',
    );
    expect(measured.checks.map((c) => c.name).join(' ')).toBe(
      'lint typecheck test generated-sync import-graph docs-drift todos secret attribution scope',
    );
    // The same input without a collector gives the same verdicts, pass and fail alike.
    expect(verdicts(await run())).toEqual(verdicts(measured));
    expect(measured.checks.find((c) => c.name === 'secret')!.ok).toBe(false);
    expect(measured.checks.find((c) => c.name === 'todos')!.ok).toBe(true);
    for (const c of report.checks) expect(typeof c.durationMs).toBe('number');
    expect(report.checks.find((c) => c.check === 'lint')!.project).toBe('rapitas-backend');
    expect(typeof report.suite!.durationMs).toBe('number');
    expect(report.commands.some((c) => c.check === 'import-graph')).toBe(true);
  }, 120_000);

  test('the status handler returns the breakdown for a runId', async () => {
    const checkTiming = await collect(() =>
      timing.trackVerificationSuite(() => timing.timeCheck('lint', async () => void tick(9))),
    );
    for (const status of ['completed', 'failed'] as const) {
      await recordJobStart(7, status, 'f', { operation: 'o', worktreePath: 'w', revision: null });
      await recordJobFinish(7, status, { status, checkTiming });
      const res = await handleRunVerificationStatus({
        params: { taskId: '7', runId: status },
        set: {},
      });
      expect(res).toMatchObject({
        status,
        checkTiming: { checks: [{ check: 'lint', durationMs: 9, concurrencyAtStart: 1 }] },
      });
    }
  });
});
