/**
 * verify-pr-not-created-hold.blocked-row.test
 *
 * The missing-PR hold leaves exactly one reason row (task 1669).
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import {
  createBlockedWriteFakeDb,
  liveFakeDb,
  metadataOf,
} from '../../../../tests/helpers/blocked-write-fake-db';

let fake = createBlockedWriteFakeDb();
const prisma = liveFakeDb(() => fake.db);
mock.module('../../../../config', () => ({ prisma }));
mock.module('../../../../config/database', () => ({ prisma }));
const markFailed = mock(async () => {});
mock.module('./shared', () => ({ markLatestExecutionFailed: markFailed }));

const { holdForMissingPr } = await import('./verify-pr-not-created-hold');

beforeEach(() => {
  markFailed.mockClear();
  fake = createBlockedWriteFakeDb({ tasks: [{ id: 1, workflowStatus: 'verify_done' }] });
});

describe('holdForMissingPr', () => {
  test('writes one row with cause, reason and taskStatusTo', async () => {
    await holdForMissingPr(1, 'gh failed', { prError: 'gh failed' });
    expect(fake.state.rows).toHaveLength(1);
    expect(fake.state.rows[0]).toMatchObject({
      cause: 'verify_pr_not_created',
      toStatus: 'verify_done',
      invariantViolation: true,
    });
    expect(metadataOf(fake.state.rows[0])).toMatchObject({
      reason: 'gh failed',
      prError: 'gh failed',
      taskStatusTo: 'blocked',
    });
    expect(markFailed).toHaveBeenCalledTimes(1);
  });

  test('a failed hold keeps one row that does not read as a hold', async () => {
    fake.fail.taskUpdate = 1;
    await holdForMissingPr(1, 'gh failed', {});
    expect(fake.rowsWithCause('verify_pr_not_created')).toHaveLength(1);
    expect(fake.holdRows()).toHaveLength(0);
  });
});
