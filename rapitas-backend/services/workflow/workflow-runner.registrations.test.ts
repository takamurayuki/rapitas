/**
 * workflow-runner.registrations.test
 *
 * The read the restart diagnostics use: which tasks the runner holds, and since
 * when. Calls the real prototype method against a stand-in registry, so no queue
 * or orchestrator is started.
 */
import { describe, expect, test } from 'bun:test';
import { WorkflowRunner } from './workflow-runner';

const read = (activeExecutions: Map<string, { taskId: number; startedAt: Date }>) =>
  WorkflowRunner.prototype.getActiveRegistrations.call({
    activeExecutions,
  } as unknown as WorkflowRunner);

describe('WorkflowRunner.getActiveRegistrations', () => {
  test('returns nothing when the runner holds no execution', () => {
    expect(read(new Map())).toEqual([]);
  });

  test('returns each registration with its task id and start time, without removing it', () => {
    const first = new Date('2026-12-04T04:02:00.000Z');
    const second = new Date('2026-12-04T04:19:00.000Z');
    const registry = new Map([
      ['1:a', { taskId: 1757, startedAt: first, queueItemId: 1 }],
      ['2:b', { taskId: 1757, startedAt: second, queueItemId: 2 }],
    ]);
    expect(read(registry)).toEqual([
      { taskId: 1757, startedAt: first },
      { taskId: 1757, startedAt: second },
    ]);
    expect(registry.size).toBe(2);
  });
});
