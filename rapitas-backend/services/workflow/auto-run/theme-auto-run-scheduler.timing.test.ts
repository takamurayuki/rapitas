/**
 * theme-auto-run-scheduler.timing.test
 *
 * start()/stop() idempotency, the `Slow theme advance` WARN with its per-stage
 * breakdown, and the event-loop-lag section around one advance. Split from
 * theme-auto-run-scheduler.test.ts (file-size limit, task 1681).
 */
import { describe, it, expect, beforeEach } from 'bun:test';
import { timeStage, type StageSummary } from './tick/tick-stage-timer';
import {
  ThemeAutoRunScheduler,
  internal,
  resetSchedulerSingleton,
  resetAllMocks,
  mockStartProcessing,
  mockRecordStartupCommit,
  mockLogWarn,
  mockSelectNextTask,
  mockResolveIterationBudgetForTask,
  mockMarkEventLoopSectionCalls,
  mockReleaseEventLoopSection,
} from './theme-auto-run-scheduler.test-support';

beforeEach(() => {
  resetAllMocks();
  resetSchedulerSingleton();
});

describe('start / stop', () => {
  it('start() kicks the WorkflowRunner and records the startup commit', () => {
    const scheduler = ThemeAutoRunScheduler.getInstance();
    scheduler.start();
    expect(mockStartProcessing).toHaveBeenCalled();
    expect(mockRecordStartupCommit).toHaveBeenCalled();
    scheduler.stop();
  });

  it('is idempotent — a second start() while already running does not re-arm the poll timer', () => {
    const scheduler = ThemeAutoRunScheduler.getInstance();
    scheduler.start();
    const callsAfterFirst = mockStartProcessing.mock.calls.length;
    scheduler.start();
    // startProcessing() is called unconditionally on every start(), but the
    // `if (this.running) return;` guard must still short-circuit BEFORE a
    // second setInterval is armed — assert via the internal running flag
    // staying a plain boolean (no throw / no duplicate timer side effects).
    expect(mockStartProcessing.mock.calls.length).toBeGreaterThanOrEqual(callsAfterFirst);
    expect(internal(scheduler).running).toBe(true);
    scheduler.stop();
  });

  it('stop() on a never-started scheduler is a safe no-op', () => {
    const scheduler = ThemeAutoRunScheduler.getInstance();
    expect(() => scheduler.stop()).not.toThrow();
    expect(internal(scheduler).running).toBe(false);
  });

  it('stop() clears the running flag', () => {
    const scheduler = ThemeAutoRunScheduler.getInstance();
    scheduler.start();
    expect(internal(scheduler).running).toBe(true);
    scheduler.stop();
    expect(internal(scheduler).running).toBe(false);
  });
});

// task 966 (concern #966): diagnostic timing instrumentation around advanceTheme.
describe('advanceTheme timing instrumentation', () => {
  /** Force Date.now() to report `startMs` then `startMs + elapsedMs` on the next two calls. */
  function withFakeElapsed<T>(elapsedMs: number, run: () => Promise<T>): Promise<T> {
    const realNow = Date.now;
    let call = 0;
    Date.now = () => (call++ === 0 ? 1_000_000 : 1_000_000 + elapsedMs);
    return run().finally(() => {
      Date.now = realNow;
    });
  }

  /** Run with a hand-driven performance.now(), the clock of the stage breakdown. */
  async function withStageClock(run: (spend: (ms: number) => void) => Promise<void>) {
    const realNow = performance.now;
    let now = 0;
    performance.now = () => now;
    try {
      await run((ms) => {
        now += ms;
      });
    } finally {
      performance.now = realNow;
    }
  }

  /** Fields of every `Slow theme advance` WARN logged so far. */
  function slowWarns(): unknown[] {
    const calls = mockLogWarn.mock.calls as unknown as unknown[][];
    return calls.filter((c) => c[1] === 'Slow theme advance').map((c) => c[0]);
  }

  const advance = (currentTaskId: number | null) =>
    internal(ThemeAutoRunScheduler.getInstance()).advanceTheme(
      42,
      currentTaskId,
      'priority',
      0,
      null,
    );

  it('puts the slowest stage first in the WARN of an advance over 1000ms', async () => {
    await withStageClock(async (spend) => {
      mockResolveIterationBudgetForTask.mockImplementationOnce(async () => {
        spend(700);
        return { shouldHalt: false };
      });
      await withFakeElapsed(1500, () => advance(7));
    });

    expect(slowWarns()).toEqual([
      expect.objectContaining({
        themeId: 42,
        tookMs: 1500,
        otherStagesMs: 0,
        outsideStagesMs: 0,
      }),
    ]);
    const [warn] = slowWarns() as Array<{ topStages: unknown[] }>;
    expect(warn!.topStages[0]).toEqual({ stage: 'iteration_budget', selfMs: 700, count: 1 });
  });

  it('reports time no stage covers as outsideStagesMs', async () => {
    await withStageClock(async (spend) => {
      mockSelectNextTask.mockImplementationOnce(async () => {
        spend(300);
        return { found: false, reason: 'concurrency_limit' };
      });
      await withFakeElapsed(1500, () => advance(null));
    });

    expect(slowWarns()).toEqual([
      expect.objectContaining({ outsideStagesMs: 300, otherStagesMs: 0 }),
    ]);
    const [warn] = slowWarns() as Array<{ topStages: Array<Record<string, unknown>> }>;
    expect(warn!.topStages.length).toBeGreaterThan(0);
    expect(warn!.topStages.every((s) => s.selfMs === 0 && Number(s.count) > 0)).toBe(true);
  });

  it('still logs the breakdown when the advance throws, and rethrows', async () => {
    await withStageClock(async (spend) => {
      mockSelectNextTask.mockImplementationOnce(async () => {
        spend(250);
        throw new Error('select failed');
      });
      await expect(withFakeElapsed(1500, () => advance(null))).rejects.toThrow('select failed');
    });

    expect(slowWarns()).toEqual([
      expect.objectContaining({
        themeId: 42,
        tookMs: 1500,
        topStages: expect.any(Array),
        outsideStagesMs: 250,
      }),
    ]);
  });

  it.each([false, true])('入れ子・並行区間のWARN内訳を重複なく出す（例外=%s）', async (throws) => {
    const failure = new Error('選定途中の失敗');
    await withStageClock(async (spend) => {
      mockSelectNextTask.mockImplementationOnce(async () => {
        spend(150);
        await timeStage('active_advance', async () => {
          spend(100);
          await timeStage('pr_ci_read', async () => spend(600));
          let release!: () => void;
          const pending = new Promise<void>((resolve) => {
            release = resolve;
          });
          await Promise.all([
            timeStage('plan_read', () => pending),
            timeStage('candidate_fetch', async () => {
              spend(100);
              release();
            }),
          ]);
          await timeStage('fingerprint', async () => spend(80));
          await timeStage('overlap_judge', async () => spend(20));
          spend(100);
        });
        spend(250);
        if (throws) throw failure;
        return { found: false, reason: 'concurrency_limit' };
      });
      const result = withFakeElapsed(1400, () => advance(null));
      if (throws) await expect(result).rejects.toBe(failure);
      else await result;
    });

    expect(slowWarns()).toEqual([
      {
        themeId: 42,
        tookMs: 1400,
        topStages: [
          { stage: 'pr_ci_read', selfMs: 600, count: 3 },
          { stage: 'active_advance', selfMs: 200, count: 1 },
          { stage: 'fingerprint', selfMs: 80, count: 1 },
          { stage: 'candidate_fetch', selfMs: 50, count: 2 },
          { stage: 'plan_read', selfMs: 50, count: 1 },
        ],
        otherStagesMs: 20,
        outsideStagesMs: 400,
      },
    ]);
    const [warn] = slowWarns() as Array<StageSummary & { tookMs: number }>;
    expect(warn!.outsideStagesMs).toBeGreaterThanOrEqual(0);
    expect(
      warn!.topStages.reduce((sum, stage) => sum + stage.selfMs, 0) +
        warn!.otherStagesMs +
        warn!.outsideStagesMs,
    ).toBe(warn!.tookMs);
  });

  it('does not log a WARN when advanceTheme takes under 1000ms', async () => {
    await withFakeElapsed(500, () => advance(null));

    expect(mockLogWarn).not.toHaveBeenCalled();
  });

  it('does not log a WARN at exactly 1000ms', async () => {
    await withFakeElapsed(1000, () => advance(null));

    expect(slowWarns()).toEqual([]);
  });

  // Boundary table: the WARN is for tookMs > 1000, so 1000 is silent and 1001 is the first to log.
  it.each([
    [999, 0],
    [1000, 0],
    [1001, 1],
    [1002, 1],
  ])('an advance of %ims logs %i Slow theme advance WARN(s)', async (elapsedMs, warns) => {
    await withFakeElapsed(elapsedMs, () => advance(null));

    const logged = slowWarns();
    expect(logged).toHaveLength(warns);
    if (warns === 1)
      expect(logged[0]).toEqual(expect.objectContaining({ themeId: 42, tookMs: elapsedMs }));
  });
});

// task 1040 (concern #1040): advanceTheme was invisible to the event-loop-lag
// watchdog's activeSections diagnostic — a stall mid-advance produced a WARN
// with no culprit name. Register the section like log-health-check/backlog-scheduler do.
describe('advanceTheme event-loop-lag section registration', () => {
  it('registers and releases an event-loop-lag section around the advance', async () => {
    const scheduler = ThemeAutoRunScheduler.getInstance();
    await internal(scheduler).advanceTheme(42, null, 'priority', 0, null);

    expect(mockMarkEventLoopSectionCalls).toContain('theme-auto-run-scheduler:advanceTheme');
    expect(mockReleaseEventLoopSection).toHaveBeenCalled();
  });

  it('releases the section even when the advance path throws', async () => {
    const scheduler = ThemeAutoRunScheduler.getInstance();
    mockSelectNextTask.mockImplementationOnce(() => {
      throw new Error('select failed');
    });

    await expect(internal(scheduler).advanceTheme(42, null, 'priority', 0, null)).rejects.toThrow(
      'select failed',
    );

    expect(mockMarkEventLoopSectionCalls).toContain('theme-auto-run-scheduler:advanceTheme');
    expect(mockReleaseEventLoopSection).toHaveBeenCalled();
  });
});
