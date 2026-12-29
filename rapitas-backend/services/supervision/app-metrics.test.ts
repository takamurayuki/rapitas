/**
 * app-metrics.test
 *
 * One test per row (1-8) of the scenario table of task 2363. Row 9 (input
 * checks) lives with the route.
 */
import { describe, expect, test } from 'bun:test';
import { computeAppMetrics } from './app-metrics';
import {
  answerRow,
  doneTask,
  fakeDb,
  jst,
  milestone,
  type FakeTables,
} from './app-metrics.test-helpers';

/** The one week 12-14 .. 12-21 (Japan time). */
async function metricsOf(tables: FakeTables) {
  const { weeks } = await computeAppMetrics({
    db: fakeDb(tables),
    readKnowledge: async () => ({ latest: null }),
    now: jst('12-16'),
    weeks: 1,
  });
  return weeks[0]!.metrics;
}

describe('app metrics scenario table', () => {
  test('row 1: one of two milestones reached in time with evidence is 0.5', async () => {
    const m = await metricsOf({
      milestone: [milestone(jst('12-10'), jst('12-09'), '合格通知'), milestone(jst('12-10'))],
    });

    expect(m.milestoneOnTimeRate).toEqual({ value: 0.5, numerator: 1, denominator: 2 });
  });

  test('row 2: reached in time with empty evidence is not counted', async () => {
    const m = await metricsOf({ milestone: [milestone(jst('12-10'), jst('12-09'), '')] });

    expect(m.milestoneOnTimeRate).toEqual({ value: 0, numerator: 0, denominator: 1 });
  });

  test('row 3: only milestones due outside the window give null', async () => {
    const m = await metricsOf({ milestone: [milestone(jst('10-01'), jst('09-30'), '根拠')] });

    expect(m.milestoneOnTimeRate).toEqual({ value: null, numerator: 0, denominator: 0 });
  });

  test('row 4: activity after a 10-day gap resumes the stall', async () => {
    const m = await metricsOf({ task: [doneTask(1, jst('11-20')), doneTask(2, jst('11-30'))] });

    expect(m.stallResumeRate).toEqual({ value: 1, numerator: 1, denominator: 1 });
  });

  test('row 5: a stall with 20 quiet days counts only in the denominator', async () => {
    const m = await metricsOf({ task: [doneTask(1, jst('11-13')), doneTask(2, jst('12-10'))] });

    expect(m.stallResumeRate).toEqual({ value: 0, numerator: 0, denominator: 1 });
  });

  test('row 6: a stall starting after weekEnd-14d is left out', async () => {
    const m = await metricsOf({ task: [doneTask(1, jst('12-02'))] });

    expect(m.stallResumeRate).toEqual({ value: null, numerator: 0, denominator: 0 });
  });

  test('row 7: proxy and rapi answers are not the person', async () => {
    const m = await metricsOf({
      task: [doneTask(1, jst('12-15'))],
      assistantAction: [answerRow('proxy', jst('12-15'), 1), answerRow('rapi', jst('12-15'), 2)],
    });

    expect(m.humanAnswersPerCompleted).toEqual({ value: 0, numerator: 0, denominator: 1 });
    expect(m.humanWaitMinutesMedian).toBeNull();
  });

  test('row 8: a week with no completed task gives null', async () => {
    const m = await metricsOf({ assistantAction: [answerRow('human', jst('12-15'))] });

    expect(m.humanAnswersPerCompleted).toEqual({ value: null, numerator: 1, denominator: 0 });
  });
});
