/**
 * summary-handler.test
 *
 * Status contract of GET /workflow/tasks/:taskId/implementation.
 */
import { describe, expect, mock, test } from 'bun:test';
import { handleImplementationSummary } from './summary-handler';

const call = async (taskId: string, deps: Record<string, unknown> = {}) => {
  const set: { status?: number | string } = {};
  const body = await handleImplementationSummary({ params: { taskId }, set }, {
    taskExists: async () => true,
    summarize: async () => ({ taskId: 5, branch: 'b' }),
    ...deps,
  } as never);
  return { status: set.status, body };
};

describe('handleImplementationSummary', () => {
  test('returns the summary with success', async () => {
    expect(await call('5')).toEqual({
      status: undefined,
      body: { success: true, taskId: 5, branch: 'b' },
    });
  });

  test('refuses a malformed id before touching the database', async () => {
    const taskExists = mock(async () => true);
    for (const id of ['5abc', '0', '-1', '5e2']) {
      expect((await call(id, { taskExists })).status).toBe(400);
    }
    expect(taskExists).not.toHaveBeenCalled();
  });

  test('answers 404 for a missing task and 500 without leaking the error', async () => {
    expect((await call('5', { taskExists: async () => false })).status).toBe(404);

    const failed = await call('5', {
      summarize: () => Promise.reject(new Error('C:\\secret\\path')),
    });
    expect(failed.status).toBe(500);
    expect(JSON.stringify(failed.body)).not.toContain('secret');
  });
});
