/**
 * hold-status.test
 *
 * readHoldStatus returns the real status, and `unknown` (never a throw) when the
 * status is unset or cannot be read.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';

type FindUnique = (args: unknown) => Promise<{ workflowStatus: string | null } | null>;
const prisma: { task?: { findUnique: FindUnique } } = {};
mock.module('../../../config/database', () => ({ prisma }));
const logger = { info() {}, debug() {}, warn() {}, error() {}, fatal() {} };
mock.module('../../../config/logger', () => ({ createLogger: () => logger, logger }));

const { readHoldStatus, UNKNOWN_HOLD_STATUS } = await import('./hold-status');

const answer = (findUnique: FindUnique) => {
  prisma.task = { findUnique };
};

beforeEach(() => {
  delete prisma.task;
});

describe('readHoldStatus', () => {
  test('returns the stored status of the asked task', async () => {
    const asked: unknown[] = [];
    answer(async (args) => {
      asked.push(args);
      return { workflowStatus: 'verify_done' };
    });

    expect(await readHoldStatus(7)).toBe('verify_done');
    expect(asked).toEqual([{ where: { id: 7 }, select: { workflowStatus: true } }]);
  });

  test.each([
    ['a null status', async () => ({ workflowStatus: null })],
    ['an empty status', async () => ({ workflowStatus: '' })],
    ['a missing row', async () => null],
    [
      'a rejected read',
      async () => {
        throw new Error('db unavailable');
      },
    ],
  ] as Array<[string, FindUnique]>)('%s is unknown', async (_name, findUnique) => {
    answer(findUnique);
    expect(await readHoldStatus(7)).toBe(UNKNOWN_HOLD_STATUS);
  });

  test('a client without the task model is unknown, not a throw', async () => {
    expect(await readHoldStatus(7)).toBe(UNKNOWN_HOLD_STATUS);
  });
});
