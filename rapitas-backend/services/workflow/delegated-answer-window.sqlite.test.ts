/**
 * delegated-answer-window.sqlite.test
 *
 * Task 1746, acceptance criterion 3 on a real SQLite database: an answer ラピ
 * gave under delegation (its `question_resolved`, its `criteria_review_adopted`
 * and the `acceptance_criteria_changed` activity it causes) never moves the
 * start of the repair-budget window or of the cost / attempts window, while a
 * person's answer and rows whose metadata is null still do.
 */
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { raw, db, disposeDatabase } from './task-iteration-budget.sqlite.test-support';

const { resolveRepairWindowStart } = await import('./verify-self-repair-budget');
const { resolveIterationWindowStart } = await import('./task-iteration-budget');
const { commitVerifyRepair } = await import('./verify-repair-commit');

const T0 = new Date('2026-12-01T00:00:00Z');
const at = (min: number) => new Date(T0.getTime() + min * 60_000);
const MARK = {
  rapiDelegation: {
    v: 1,
    category: 'criteria_adoption',
    activationId: 'a1',
    pauseTransitionId: 1,
    shadowActionId: 1,
  },
};

let taskId = 0;
beforeEach(async () => {
  await raw.activityLog.deleteMany();
  await raw.workflowTransition.deleteMany();
  await raw.task.deleteMany();
  const task = await raw.task.create({
    data: { title: 'window', status: 'in-progress', workflowStatus: 'in_progress' },
  });
  taskId = task.id;
});
afterAll(disposeDatabase);

const transition = (cause: string, minute: number, metadata: Record<string, unknown> = {}) =>
  raw.workflowTransition.create({
    data: {
      taskId,
      fromStatus: 'awaiting_question',
      toStatus: 'in_progress',
      actor: 'system',
      cause,
      metadata: JSON.stringify(metadata),
      createdAt: at(minute),
    },
  });
const activity = (minute: number, metadata: string | null) =>
  raw.activityLog.create({
    data: { taskId, action: 'acceptance_criteria_changed', metadata, createdAt: at(minute) },
  });

/** Baseline boundary every case starts from: a person's answer at minute 10. */
const humanBoundary = () => transition('question_resolved', 10, { sourceLabel: 'answer' });

type Reader = (id: number) => Promise<Date | null>;
const READERS: [string, Reader][] = [
  ['repair window', resolveRepairWindowStart],
  ['iteration window', resolveIterationWindowStart],
];

describe.each(READERS)('%s', (_name, read) => {
  test.each([
    ['delegated question_resolved', () => transition('question_resolved', 20, MARK), 10],
    ['human question_resolved', () => transition('question_resolved', 20, { actor: 'user' }), 20],
    [
      'delegated criteria change activity',
      () => activity(20, JSON.stringify({ actor: 'rapi:delegation', after: ['x'] })),
      10,
    ],
    [
      'human criteria change activity',
      () => activity(20, JSON.stringify({ actor: 'user:research-criteria-review' })),
      20,
    ],
    ['activity with null metadata', () => activity(20, null), 20],
  ] as const)('%s', async (_case, seed, expectedMinute) => {
    await humanBoundary();
    await seed();
    expect((await read(taskId))?.toISOString()).toBe(at(expectedMinute).toISOString());
  });
});

describe('iteration window: criteria_review_adopted', () => {
  test.each([
    ['delegated', { after: ['x'], chosenBy: 'rapi', ...MARK }, 10],
    ['person', { after: ['x'], chosenBy: 'person' }, 20],
  ] as const)('%s adoption', async (_case, metadata, expectedMinute) => {
    await humanBoundary();
    await transition('criteria_review_adopted', 20, metadata);
    const start = await resolveIterationWindowStart(taskId);
    expect(start?.toISOString()).toBe(at(expectedMinute).toISOString());
  });
});

describe('verify-repair-commit window', () => {
  /** Two repairs at minutes 11 and 12, then the row under test at minute 20. */
  async function admit(seed: () => Promise<unknown>) {
    await humanBoundary();
    await transition('verify_repair', 11);
    await transition('verify_repair', 12);
    await seed();
    const task = await raw.task.findUniqueOrThrow({ where: { id: taskId } });
    return commitVerifyRepair(db, {
      taskId,
      updatedAt: task.updatedAt,
      workflowStatus: 'in_progress',
      executionId: null,
      max: 2,
      reason: 'r',
      verifyContent: 'v',
      caller: 'test',
    }).catch(() => ({ committed: false as const, reason: 'threw_after_budget' }));
  }

  test.each([
    ['delegated question_resolved', () => transition('question_resolved', 20, MARK), true],
    ['human question_resolved', () => transition('question_resolved', 20, {}), false],
    [
      'delegated criteria activity',
      () => activity(20, JSON.stringify({ actor: 'rapi:delegation' })),
      true,
    ],
    ['null-metadata activity', () => activity(20, null), false],
  ] as const)('%s', async (_case, seed, exhausted) => {
    const result = await admit(seed);
    const reason = result.committed ? null : result.reason;
    expect(reason === 'budget_exhausted').toBe(exhausted);
  });
});
