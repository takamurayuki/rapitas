/**
 * requirement-replan-exhausted.blocked-row.test
 *
 * The exhausted-replan hold leaves exactly one reason row; a moved task gets neither hold nor
 * row (task 1669).
 */
import { describe, expect, test } from 'bun:test';
import { createBlockedWriteFakeDb, metadataOf } from '../../tests/helpers/blocked-write-fake-db';
import {
  holdExhaustedReplanInTx,
  REQUIREMENT_REPLAN_EXHAUSTED_CAUSE,
} from './requirement-replan-exhausted';

const detail = { priorReplans: 3, windowExhausted: false, reason: null };

async function hold(over: { updatedAt?: Date } = {}) {
  const fake = createBlockedWriteFakeDb({ tasks: [{ id: 1, workflowStatus: 'verify_done' }] });
  const task = {
    ...(fake.state.tasks[0] as never as Parameters<typeof holdExhaustedReplanInTx>[1]),
  };
  const held = await fake.db.$transaction((tx) =>
    holdExhaustedReplanInTx(tx as never, { ...task, ...over }, detail),
  );
  return { fake, held };
}

describe('holdExhaustedReplanInTx', () => {
  test('writes one row with cause, reason and taskStatusTo', async () => {
    const { fake, held } = await hold();
    expect(held).toBe(true);
    expect(fake.state.rows).toHaveLength(1);
    expect(fake.state.rows[0].cause).toBe(REQUIREMENT_REPLAN_EXHAUSTED_CAUSE);
    expect(metadataOf(fake.state.rows[0])).toMatchObject({
      taskStatusTo: 'blocked',
      priorReplans: 3,
    });
    expect(metadataOf(fake.state.rows[0]).reason).toBeTruthy();
  });

  test('a task that moved is neither held nor recorded', async () => {
    const { fake, held } = await hold({ updatedAt: new Date(0) });
    expect(held).toBe(false);
    expect(fake.state.rows).toHaveLength(0);
    expect(fake.state.tasks[0].status).toBe('in-progress');
  });
});
