/**
 * watch-metrics-db.test
 *
 * The DB-derived watch numbers (task 1651): completions by completedAt, bounces,
 * waits on a human, the supervisor's manual operations and the review fail rate.
 */
import { describe, expect, it } from 'bun:test';
import {
  countBounces,
  countCompleted,
  countManualOperations,
  summarizeHumanWait,
  summarizeJury,
} from './watch-metrics-db';

const NOW = new Date('2026-12-01T00:00:00.000Z');
const HOUR = 3_600_000;
const hoursAgo = (h: number) => new Date(NOW.getTime() - h * HOUR);

const transition = (over: {
  taskId?: number;
  fromStatus?: string | null;
  toStatus?: string;
  actor?: string;
  cause?: string;
  createdAt?: Date;
}) => ({
  taskId: 1,
  fromStatus: 'in_progress' as string | null,
  toStatus: 'in_progress',
  actor: 'system',
  cause: 'auto_advance',
  createdAt: hoursAgo(1),
  ...over,
});

describe('countCompleted', () => {
  it('counts by completedAt and not a held completed → completed row', () => {
    // The held task stays verify_done: no completedAt, status not done.
    const held = { status: 'in-progress', workflowStatus: 'verify_done', completedAt: null };
    const done = { status: 'done', workflowStatus: 'completed', completedAt: hoursAgo(1) };
    const holdRow = transition({
      fromStatus: 'completed',
      toStatus: 'completed',
      cause: 'auto_merge_blocked',
    });
    expect(countCompleted([held], NOW)).toEqual([0, 0, 0, 0]);
    expect(countCompleted([held, done], NOW)).toEqual([1, 0, 0, 0]);
    expect(countBounces([holdRow], NOW).total).toEqual([0, 0, 0, 0]);
  });

  it('buckets done and completed tasks into their windows', () => {
    const tasks = [
      { status: 'done', completedAt: hoursAgo(1) },
      { status: 'completed', completedAt: hoursAgo(25) },
      { status: 'done', completedAt: hoursAgo(24) },
      { status: 'done', completedAt: hoursAgo(97) },
      { status: 'todo', completedAt: hoursAgo(1) },
    ];
    expect(countCompleted(tasks, NOW)).toEqual([1, 2, 0, 0]);
  });
});

describe('countBounces', () => {
  it('counts only the six bounce causes and breaks them down', () => {
    const result = countBounces(
      [
        transition({ cause: 'verify_repair' }),
        transition({ cause: 'verify_repair', createdAt: hoursAgo(30) }),
        transition({ cause: 'ci_repair' }),
        transition({ cause: 'plan_critic_failed' }),
        transition({ cause: 'auto_advance' }),
      ],
      NOW,
    );
    expect(result.total).toEqual([3, 1, 0, 0]);
    expect(result.byCause.verify_repair).toEqual([1, 1, 0, 0]);
    expect(result.byCause.ci_repair).toEqual([1, 0, 0, 0]);
    expect(result.byCause.research_critic_failed).toEqual([0, 0, 0, 0]);
  });
});

describe('countManualOperations', () => {
  const user = (cause: string, createdAt = hoursAgo(2)) =>
    transition({ actor: 'user', cause, createdAt });

  it('splits user rows into four groups whose sum equals the total', () => {
    const result = countManualOperations(
      [
        user('question_resolved'),
        user('intake_question_answered'),
        user('task_fit_split_declined'),
        user('manual_status_change'),
        user('some_future_cause'),
        user('plan_revision_requested'),
        user('manual_plan_approved'),
        user('plan_decision_override'),
        user('adversarial_review_hold_resolved'),
        user('task_retried'),
        user('manual_execution_stop_revert'),
        user('task_retried', hoursAgo(30)),
        user('question_auto_adopted'),
        transition({ actor: 'system', cause: 'question_resolved' }),
        transition({ actor: 'verifier', cause: 'task_retried' }),
      ],
      NOW,
    );
    expect(result.total).toEqual([11, 1, 0, 0]);
    expect(result.byGroup.answer[0]).toBe(3);
    expect(result.byGroup.fix[0]).toBe(2);
    expect(result.byGroup.plan[0]).toBe(4);
    expect(result.byGroup.retry).toEqual([2, 1, 0, 0]);
    for (let i = 0; i < 4; i++) {
      const sum = Object.values(result.byGroup).reduce((n, series) => n + series[i]!, 0);
      expect(sum).toBe(result.total[i]!);
    }
  });

  it('treats a cause named like an object member as an ordinary one', () => {
    const odd = countManualOperations([user('constructor')], NOW);
    expect(odd.byGroup.fix[0]).toBe(1);
    expect(countBounces([transition({ cause: 'constructor' })], NOW).total[0]).toBe(0);
  });

  it('returns zeros for no rows', () => {
    expect(countManualOperations([], NOW).total).toEqual([0, 0, 0, 0]);
  });
});

describe('summarizeHumanWait', () => {
  const enter = (at: Date, taskId = 1) =>
    transition({ taskId, toStatus: 'awaiting_question', createdAt: at });
  const leave = (at: Date, taskId = 1) =>
    transition({ taskId, fromStatus: 'awaiting_question', createdAt: at });

  it('clips a wait that crosses two windows', () => {
    const result = summarizeHumanWait([leave(hoursAgo(20)), enter(hoursAgo(30))], new Set(), NOW);
    expect(result.ms).toEqual([4 * HOUR, 6 * HOUR, 0, 0]);
    expect(result.count).toEqual([1, 1, 0, 0]);
    expect(result.unclosed).toBe(0);
  });

  it('keeps one interval when a second row into awaiting_question is written', () => {
    const result = summarizeHumanWait(
      [enter(hoursAgo(5)), enter(hoursAgo(3)), leave(hoursAgo(2))],
      new Set(),
      NOW,
    );
    expect(result.count[0]).toBe(1);
    expect(result.ms[0]).toBe(3 * HOUR);
  });

  it('counts a still-waiting task up to now, even one that began before the range', () => {
    const result = summarizeHumanWait([enter(hoursAgo(200))], new Set([1]), NOW);
    expect(result.ms).toEqual([24 * HOUR, 24 * HOUR, 24 * HOUR, 24 * HOUR]);
    expect(result.count).toEqual([1, 1, 1, 1]);
  });

  it('leaves a wait with no end record out of the total and reports it', () => {
    const result = summarizeHumanWait([enter(hoursAgo(5))], new Set(), NOW);
    expect(result.ms).toEqual([0, 0, 0, 0]);
    expect(result.count).toEqual([0, 0, 0, 0]);
    expect(result.unclosed).toBe(1);
  });

  it('separates tasks and ignores a leave with no start', () => {
    const result = summarizeHumanWait(
      [enter(hoursAgo(4), 1), leave(hoursAgo(1), 2), leave(hoursAgo(3), 1)],
      new Set(),
      NOW,
    );
    expect(result.ms[0]).toBe(HOUR);
    expect(result.count[0]).toBe(1);
  });
});

describe('summarizeJury', () => {
  const run = (status: string, verdict: string | null, finishedAt: Date | null = hoursAgo(1)) => ({
    status,
    verdict,
    finishedAt,
  });

  it('uses only reviews with a pass or fail verdict that were not discarded', () => {
    const result = summarizeJury(
      [
        run('applied', 'pass'),
        run('applied', 'pass'),
        run('applied', 'fail'),
        run('discarded_stale', 'fail'),
        run('busy_skipped', null),
        run('abandoned', null),
        run('applied', 'unknown'),
        run('running', null, null),
        run('applied', 'fail', hoursAgo(30)),
      ],
      NOW,
    );
    expect(result.fail).toEqual([1, 1, 0, 0]);
    expect(result.judged).toEqual([3, 1, 0, 0]);
  });
});
