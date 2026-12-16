/**
 * dependency-refs.test
 *
 * Which task ids a task's text makes it wait for: the description always
 * counts, the plan only while it is still the plan the task will follow.
 */
import { describe, expect, test } from 'bun:test';
import { dependencyRefsOf, isPlanSuperseded } from '../dependency-refs';

// The sentence task 1957's rejected plan carried on 2026-12-16.
const STALE = '| `services/memory/a.ts` | 626 | 既存の 1958 | 1957 を 1958 に依存させる |';

describe('isPlanSuperseded', () => {
  test.each([
    ['draft', true],
    ['research_done', true],
    [null, false],
    ['plan_created', false],
    ['plan_approved', false],
    ['in_progress', false],
    ['verify_done', false],
    ['awaiting_question', false],
  ] as const)('%s → %s', (status, expected) => {
    expect(isPlanSuperseded(status)).toBe(expected);
  });
});

describe('dependencyRefsOf', () => {
  const side = (workflowStatus: string | null, description: string | null = null) => ({
    taskId: 1957,
    plan: STALE,
    description,
    workflowStatus,
  });

  test('a plan the task still follows names its prerequisite', () => {
    expect(dependencyRefsOf(side('plan_approved'))).toEqual([1958]);
    expect(dependencyRefsOf(side('in_progress'))).toEqual([1958]);
  });

  test('a plan sent back for rewriting names nothing', () => {
    expect(dependencyRefsOf(side('research_done'))).toEqual([]);
    expect(dependencyRefsOf(side('draft'))).toEqual([]);
  });

  test('the description counts whatever the status', () => {
    expect(dependencyRefsOf(side('research_done', 'タスク 77 の完了後に実施'))).toEqual([77]);
  });

  test('a side without a status is read as before', () => {
    expect(dependencyRefsOf({ taskId: 1957, plan: STALE, description: null })).toEqual([1958]);
  });
});
