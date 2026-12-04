/**
 * answer-record-outcome
 *
 * What happened after one answer: whether the task was asked again, how many
 * times it was bounced, and whether it completed before the next answer. Pure; the window is
 * given by transition ids, which order a task's transitions without clock skew.
 */
import { BOUNCE_CAUSES } from '../../self-improvement/loop-metrics';
import type { AnswerOutcome } from './answer-record-types';

const BOUNCES = new Set<string>(BOUNCE_CAUSES);

/** Input to {@link computeOutcome}. */
export interface OutcomeInput {
  /** Largest transition id of the answer; the window starts after it. */
  lastAnswerId: number;
  /** First transition id of the task's next answer; the window ends before it. */
  windowEndId: number;
  /** The task's transitions (any order). */
  transitions: { id: number; cause: string; toStatus: string }[];
  /** Current `Task.workflowStatus`; undefined when the task row is missing. */
  taskStatus: string | null | undefined;
  now: Date;
}

/**
 * The outcome of one answer. A missing task yields nulls, never a guess.
 *
 * @param input - Window, transitions and the task's status. / 窓・遷移・タスクの状態
 * @returns The outcome, and `task_missing` when the task row is gone. / 結果
 */
export function computeOutcome(input: OutcomeInput): {
  outcome: AnswerOutcome;
  unknown?: 'task_missing';
} {
  const observedAt = input.now.toISOString();
  if (input.taskStatus === undefined) {
    return {
      outcome: { reQuestioned: null, bounceCount: null, completed: null, observedAt },
      unknown: 'task_missing',
    };
  }
  const inWindow = input.transitions.filter(
    (t) => t.id > input.lastAnswerId && t.id < input.windowEndId,
  );
  return {
    outcome: {
      reQuestioned: inWindow.some((t) => t.toStatus === 'awaiting_question'),
      bounceCount: inWindow.filter((t) => BOUNCES.has(t.cause)).length,
      // NOTE: Read from the window, not Task.workflowStatus: the task's status now
      // belongs to its last answer, and a reopened task did complete after this one.
      completed: inWindow.some((t) => t.toStatus === 'completed'),
      observedAt,
    },
  };
}
