/**
 * tick-stage-timer.test
 *
 * Self time (inner stages subtracted), time outside every stage, and the
 * ranking used by the `Slow theme advance` WARN (task 1681). The clock is
 * driven by hand so every number is deterministic.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import {
  measureTickStages,
  summarizeStages,
  timeStage,
  timeStageSync,
  type TickStageReport,
} from '../tick-stage-timer';

const realNow = performance.now;
let now = 0;
beforeEach(() => {
  now = 0;
  performance.now = () => now;
});
afterEach(() => {
  performance.now = realNow;
});

/** Move the fake clock forward. */
const spend = (ms: number): void => {
  now += ms;
};

/** A promise the test resolves by hand. */
function gate(): { promise: Promise<void>; open: () => void } {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

/** Sum of every stage's self time plus the time outside the stages. */
function accounted(report: TickStageReport): number {
  const self = Object.values(report.selfMs).reduce((sum, ms) => sum + ms, 0);
  return self + report.outsideMs;
}

describe('measureTickStages — self time', () => {
  it('subtracts the inner stage from the outer one; stages stay inclusive', async () => {
    const report = await measureTickStages(1, () =>
      timeStage('active_advance', async () => {
        spend(10);
        await timeStage('pr_ci_read', async () => spend(70));
        spend(20);
      }),
    );

    expect(report.selfMs.active_advance).toBe(30);
    expect(report.selfMs.pr_ci_read).toBe(70);
    expect(report.stages.active_advance?.ms).toBe(100);
    expect(report.outsideMs).toBe(0);
    expect(accounted(report)).toBe(report.totalMs);
  });

  it('does not double count three levels or a stage nested in itself', async () => {
    const report = await measureTickStages(1, () =>
      timeStage('active_advance', async () => {
        spend(5);
        await timeStage('candidate_fetch', async () => {
          spend(7);
          await timeStage('plan_read', async () => spend(11));
          await timeStage('candidate_fetch', async () => spend(13));
        });
      }),
    );

    expect(report.selfMs).toEqual({ active_advance: 5, candidate_fetch: 20, plan_read: 11 });
    expect(accounted(report)).toBe(36);
  });

  it('splits overlapping sibling stages instead of counting the same time twice', async () => {
    const report = await measureTickStages(1, () =>
      timeStage('active_advance', async () => {
        const g = gate();
        const both = Promise.all([
          timeStage('repair_check', () => g.promise),
          timeStage('pr_ci_read', () => g.promise),
        ]);
        spend(100);
        g.open();
        await both;
      }),
    );

    expect(report.selfMs.repair_check).toBe(50);
    expect(report.selfMs.pr_ci_read).toBe(50);
    // A stage with no time of its own has no entry.
    expect(report.selfMs.active_advance).toBeUndefined();
    expect(report.outsideMs).toBe(0);
    expect(accounted(report)).toBe(100);
  });

  it('counts the gaps before, between and after the stages as outside time', async () => {
    const report = await measureTickStages(1, async () => {
      spend(3);
      await timeStage('repair_check', async () => spend(10));
      spend(4);
      timeStageSync('overlap_judge', () => spend(20));
      spend(5);
    });

    expect(report.outsideMs).toBe(12);
    expect(report.totalMs).toBe(42);
    expect(accounted(report)).toBe(42);
  });

  it('subtracts a synchronous stage from its parent', async () => {
    const report = await measureTickStages(1, () =>
      timeStage('active_advance', async () => {
        spend(8);
        timeStageSync('overlap_judge', () => spend(32));
      }),
    );

    expect(report.selfMs).toEqual({ active_advance: 8, overlap_judge: 32 });
  });

  it('leaves a stage that has not finished by the end of the tick out of the stages', async () => {
    const g = gate();
    let pending: Promise<void> = Promise.resolve();
    const report = await measureTickStages(1, async () => {
      pending = timeStage('pr_ci_read', () => g.promise);
      spend(40);
    });
    g.open();
    await pending;

    expect(report.selfMs).toEqual({});
    expect(report.outsideMs).toBe(40);
  });

  it('hands the report to onReport even when the advance throws', async () => {
    const seen: TickStageReport[] = [];

    await expect(
      measureTickStages(
        9,
        () =>
          timeStage('repair_check', async () => {
            spend(15);
            throw new Error('boom');
          }),
        (r) => seen.push(r),
      ),
    ).rejects.toThrow('boom');

    expect(seen).toHaveLength(1);
    expect(seen[0]!.themeId).toBe(9);
    expect(seen[0]!.selfMs.repair_check).toBe(15);
  });
});

describe('summarizeStages', () => {
  const report = (selfMs: TickStageReport['selfMs'], outsideMs: number): TickStageReport => ({
    themeId: 1,
    totalMs: 0,
    outsideMs,
    selfMs,
    stages: Object.fromEntries(Object.keys(selfMs).map((name) => [name, { ms: 999, count: 2 }])),
  });

  it('ranks by self time, keeps five stages and folds the rest into otherStagesMs', () => {
    const summary = summarizeStages(
      report(
        {
          repair_check: 10,
          iteration_budget: 70,
          active_advance: 30,
          slot_resource_gate: 50,
          pr_ci_read: 60,
          candidate_fetch: 40,
          plan_read: 20.4,
        },
        12.6,
      ),
    );

    expect(summary.topStages).toEqual([
      { stage: 'iteration_budget', selfMs: 70, count: 2 },
      { stage: 'pr_ci_read', selfMs: 60, count: 2 },
      { stage: 'slot_resource_gate', selfMs: 50, count: 2 },
      { stage: 'candidate_fetch', selfMs: 40, count: 2 },
      { stage: 'active_advance', selfMs: 30, count: 2 },
    ]);
    expect(summary.otherStagesMs).toBe(30);
    expect(summary.outsideStagesMs).toBe(13);
  });

  it('keeps TICK_STAGES order for equal times and honours the limit', () => {
    const summary = summarizeStages(report({ plan_read: 5, repair_check: 5 }, 0), 1);

    expect(summary.topStages).toEqual([{ stage: 'repair_check', selfMs: 5, count: 2 }]);
    expect(summary.otherStagesMs).toBe(5);
  });

  it('returns an empty ranking when no stage ran', async () => {
    const empty = await measureTickStages(1, async () => spend(25));

    expect(summarizeStages(empty)).toEqual({
      topStages: [],
      otherStagesMs: 0,
      outsideStagesMs: 25,
    });
  });
});
