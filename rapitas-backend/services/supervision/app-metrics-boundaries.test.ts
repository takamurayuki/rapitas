/**
 * app-metrics-boundaries.test
 *
 * Edges of the app metrics: empty and null data, week and due-day boundaries,
 * stall thresholds, ordering and the exact title prefixes.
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

const NONE = { value: null, numerator: 0, denominator: 0 };
/** The week of `now` is [12-14 00:00, 12-21 00:00) Japan time. */
const START = jst('12-14', '00:00:00.000');
const END = jst('12-21', '00:00:00.000');
const before = (at: Date) => new Date(at.getTime() - 1);

async function weeksOf(tables: FakeTables, weeks = 1) {
  return (
    await computeAppMetrics({
      db: fakeDb(tables),
      readKnowledge: async () => ({ latest: null }),
      now: jst('12-16'),
      weeks,
    })
  ).weeks;
}
const metricsOf = async (tables: FakeTables) => (await weeksOf(tables))[0]!.metrics;

const created = (at: Date, title: string, status = 'cancelled') => ({
  createdAt: at,
  title,
  status,
  completedAt: null,
});
const view = (at: Date) => ({ actionType: 'page_viewed', createdAt: at });

describe('app metrics boundaries', () => {
  test('empty database returns nulls and zeros', async () => {
    const weeks = await weeksOf({}, 2);

    expect(weeks.map((w) => w.weekStart)).toEqual(['2026-12-07', '2026-12-14']);
    expect(weeks[1]!.weekEnd).toBe(END.toISOString());
    expect(weeks[1]!.metrics).toEqual({
      milestoneOnTimeRate: NONE,
      stallResumeRate: NONE,
      studyResultWeeks: 0,
      autoFiledCancelRate: NONE,
      humanAnswersPerCompleted: NONE,
      humanWaitMinutesMedian: null,
      knowledgeEffect: null,
      activeDays: 0,
    });
  });

  test('null and unreadable columns are skipped', async () => {
    const m = await metricsOf({
      milestone: [milestone(null, jst('12-09'), '根拠'), milestone(jst('12-10'), null, null)],
      assistantAction: [
        { ...answerRow('human', jst('12-15')), resultJson: null },
        { ...answerRow('human', jst('12-15')), resultJson: '{broken' },
        { ...answerRow('human', jst('12-15')), resultJson: '[1]' },
        answerRow('human', jst('12-15'), null),
        answerRow('human', jst('12-15'), 999),
      ],
    });

    expect(m.milestoneOnTimeRate).toEqual({ value: 0, numerator: 0, denominator: 1 });
    expect(m.humanAnswersPerCompleted.numerator).toBe(2);
    expect(m.humanWaitMinutesMedian).toBeNull();
  });

  test('whitespace evidence is empty', async () => {
    const m = await metricsOf({ milestone: [milestone(jst('12-10'), jst('12-09'), ' 　\n')] });

    expect(m.milestoneOnTimeRate.numerator).toBe(0);
  });

  test('week is half open', async () => {
    const m = await metricsOf({
      task: [START, before(END), END, before(START)].map((at) => created(at, '[Bug] x')),
      userBehavior: [view(START), view(END), view(before(START))],
      workflowTransition: [START, END, before(START)].map((createdAt, id) => ({
        id,
        cause: 'screen_mock_chosen',
        createdAt,
      })),
      assistantAction: [answerRow('human', START), answerRow('human', END)],
      goalStudyResult: [{ projectId: 1, createdAt: END }],
    });

    expect(m.autoFiledCancelRate.denominator).toBe(2);
    expect(m.activeDays).toBe(1);
    expect(m.humanAnswersPerCompleted.numerator).toBe(2);
    expect(m.studyResultWeeks).toBe(0);
  });

  test('due day ends at JST midnight', async () => {
    // Stored as UTC 0:00, the way the milestone form saves a date.
    const due = new Date('2026-12-10T00:00:00Z');
    const m = await metricsOf({
      milestone: [
        milestone(due, jst('12-10', '23:59:59.999'), '根拠'),
        milestone(due, jst('12-11', '00:00:00.000'), '根拠'),
      ],
    });

    expect(m.milestoneOnTimeRate).toEqual({ value: 0.5, numerator: 1, denominator: 2 });
  });

  test('stall boundaries at 7 and 14 days', async () => {
    const sevenDays = await metricsOf({
      task: [doneTask(1, jst('11-13')), doneTask(2, jst('11-20'))],
      goalStudyResult: [
        { projectId: 1, createdAt: jst('11-27') },
        { projectId: 1, createdAt: jst('12-04') },
        { projectId: 1, createdAt: jst('12-11') },
      ],
    });
    // Quiet from 11-05: the stall starts 11-12. Later gaps are all seven days.
    const resumedOn = (day: string) =>
      metricsOf({
        task: ['11-05', day, '12-03', '12-10'].map((d, i) => doneTask(i, jst(d))),
      });
    const fourteenDays = await resumedOn('11-26');
    const oneMsLater = await metricsOf({
      task: [
        doneTask(1, jst('11-05')),
        doneTask(2, jst('11-26', '12:00:00.001')),
        doneTask(3, jst('12-03', '12:00:00.001')),
        doneTask(4, jst('12-10')),
      ],
    });

    expect(sevenDays.stallResumeRate).toEqual(NONE);
    expect(fourteenDays.stallResumeRate).toEqual({ value: 1, numerator: 1, denominator: 1 });
    expect(oneMsLater.stallResumeRate).toEqual({ value: 0, numerator: 0, denominator: 1 });
  });

  test('activities are sorted before stall detection', async () => {
    const m = await metricsOf({
      task: [
        doneTask(2, jst('11-30')),
        doneTask(1, jst('11-20')),
        doneTask(3, jst('11-20')),
        doneTask(4, jst('11-20'), null),
      ],
      pomodoroSession: [{ taskId: 4, completedAt: jst('11-25') }],
    });

    // The task without a goal adds no activity, and equal times add no stall.
    expect(m.stallResumeRate).toEqual({ value: 1, numerator: 1, denominator: 1 });
  });

  test('every activity source and goal is counted on its own', async () => {
    const m = await metricsOf({
      task: [doneTask(1, jst('11-20')), doneTask(2, jst('01-01'), 2)],
      pomodoroSession: [{ taskId: 1, completedAt: jst('11-30') }],
      goalStudyResult: [{ projectId: 2, createdAt: jst('11-20') }],
      milestone: [{ ...milestone(null, jst('11-30')), projectId: 2 }],
    });

    expect(m.stallResumeRate).toEqual({ value: 1, numerator: 2, denominator: 2 });
  });

  test('study result weeks counts distinct weeks of the last four', async () => {
    const m = await metricsOf({
      goalStudyResult: ['11-23', '11-24', '12-07', '12-20'].map((day) => ({
        projectId: 1,
        createdAt: jst(day),
      })),
    });

    expect(m.studyResultWeeks).toBe(3);
  });

  test('auto filed prefix is exact', async () => {
    const m = await metricsOf({
      task: [
        created(jst('12-15'), '[Bug] a'),
        created(jst('12-15'), '[Concern] b', 'done'),
        created(jst('12-15'), '[Security] c', 'todo'),
        created(jst('12-15'), '[bug] d'),
        created(jst('12-15'), '［Bug］ e'),
        created(jst('12-15'), ' [Bug] f'),
      ],
    });

    expect(m.autoFiledCancelRate).toEqual({ value: 1 / 3, numerator: 1, denominator: 3 });
  });

  test('median of an even count averages the middle two', async () => {
    const asked = jst('12-15');
    const after = (minutes: number) => new Date(asked.getTime() + minutes * 60_000);
    const m = await metricsOf({
      workflowTransition: [{ id: 1, cause: 'x', createdAt: asked }],
      assistantAction: [40, 10, 20, 100].map((minutes) => answerRow('human', after(minutes), 1)),
    });

    expect(m.humanWaitMinutesMedian).toBe(30);
  });

  test('knowledge effect returns the stored figures only', async () => {
    const latest = {
      effectSize: 0.1,
      intervalOrPValue: '95%CI [0.0, 0.2] (n=5 with / 6 without)',
      pairedN: 5,
      methodVersion: 'm',
    };
    const { weeks } = await computeAppMetrics({
      db: fakeDb({}),
      readKnowledge: async () => ({ latest }),
      now: jst('12-16'),
      weeks: 2,
    });

    for (const week of weeks) {
      expect(week.metrics.knowledgeEffect).toEqual({
        effectSize: 0.1,
        intervalOrPValue: latest.intervalOrPValue,
        pairedN: 5,
      });
    }
  });

  test('older weeks read back far enough for their own windows', async () => {
    // Three weeks: the oldest ends 12-07, so its stall window opens 10-26.
    const weeks = await weeksOf(
      {
        task: [doneTask(1, jst('10-20')), doneTask(2, jst('10-30'))],
        milestone: [milestone(jst('11-10'), jst('11-10'), '根拠')],
      },
      3,
    );

    // Without the 10-20 read, the stall starting 10-27 would be missing (2, not 3).
    expect(weeks[0]!.metrics.stallResumeRate).toMatchObject({ numerator: 2, denominator: 3 });
    expect(weeks[0]!.metrics.milestoneOnTimeRate.numerator).toBe(1);
  });
});
