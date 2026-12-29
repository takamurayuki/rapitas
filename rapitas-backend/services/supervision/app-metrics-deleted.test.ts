/**
 * app-metrics-deleted.test
 *
 * Tasks moved to the trash still count: an auto-filed task deleted after being
 * found bogus is a discarded filing, and a deleted finished task was finished.
 * Without this the cancel rate read 0/5 on 2026-12-28 while four bogus filings
 * of that day sat in the trash.
 */
import { describe, expect, test } from 'bun:test';
import { computeAppMetrics } from './app-metrics';
import { fakeDb, jst, type FakeTables } from './app-metrics.test-helpers';

async function metricsOf(tables: FakeTables) {
  const result = await computeAppMetrics({
    db: fakeDb(tables),
    readKnowledge: async () => ({ latest: null }),
    now: jst('12-16'),
    weeks: 1,
  });
  return result.weeks[0]!.metrics;
}

/** A trash row as `snapshotTaskForTrash` writes it. */
function trashed(
  task: { title: string; status: string; createdAt: Date; completedAt?: Date | null },
  deletedAt: Date,
  restoredAt: Date | null = null,
) {
  return {
    title: task.title,
    deletedAt,
    restoredAt,
    snapshotJson: JSON.stringify({
      task: { ...task, completedAt: task.completedAt ?? null },
      subtasks: [],
    }),
  };
}

const live = (title: string, status: string) => ({
  createdAt: jst('12-15'),
  completedAt: null,
  title,
  status,
});

describe('app metrics count tasks moved to the trash', () => {
  test('a deleted auto-filed task counts as discarded', async () => {
    const m = await metricsOf({
      task: [live('[Bug] kept', 'todo')],
      deletedTask: [
        trashed(
          { title: '[Bug] bogus', status: 'cancelled', createdAt: jst('12-15') },
          jst('12-15'),
        ),
        trashed(
          { title: '[Concern] bogus', status: 'todo', createdAt: jst('12-16') },
          jst('12-17'),
        ),
      ],
    });

    expect(m.autoFiledCancelRate).toEqual({ value: 2 / 3, numerator: 2, denominator: 3 });
  });

  test('a deleted auto-filed task that was finished first is not discarded', async () => {
    const m = await metricsOf({
      deletedTask: [
        trashed(
          {
            title: '[Bug] fixed then pruned',
            status: 'done',
            createdAt: jst('12-15'),
            completedAt: jst('12-15', '18:00:00.000'),
          },
          jst('12-16'),
        ),
      ],
    });

    expect(m.autoFiledCancelRate).toEqual({ value: 0, numerator: 0, denominator: 1 });
  });

  test('a deleted finished task stays in the completed count', async () => {
    const m = await metricsOf({
      workflowTransition: [{ cause: 'screen_mock_chosen', createdAt: jst('12-15') }],
      deletedTask: [
        trashed(
          { title: 'task', status: 'done', createdAt: jst('12-01'), completedAt: jst('12-15') },
          jst('12-16'),
        ),
      ],
    });

    expect(m.humanAnswersPerCompleted).toEqual({ value: 1, numerator: 1, denominator: 1 });
  });

  test('restored, out-of-week, non-auto-filed and unreadable trash rows are not counted', async () => {
    const m = await metricsOf({
      deletedTask: [
        trashed(
          { title: '[Bug] restored', status: 'cancelled', createdAt: jst('12-15') },
          jst('12-15'),
          jst('12-15', '13:00:00.000'),
        ),
        trashed(
          { title: '[Bug] last week', status: 'cancelled', createdAt: jst('12-10') },
          jst('12-15'),
        ),
        trashed(
          { title: 'plain task', status: 'cancelled', createdAt: jst('12-15') },
          jst('12-15'),
        ),
        {
          title: '[Bug] broken',
          deletedAt: jst('12-15'),
          restoredAt: null,
          snapshotJson: '{broken',
        },
      ],
    });

    expect(m.autoFiledCancelRate).toEqual({ value: null, numerator: 0, denominator: 0 });
  });
});
