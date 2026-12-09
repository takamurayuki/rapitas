/**
 * theme-active-set.wake.test
 *
 * A slot release raises the scheduler wake only once its write is committed: through a plain client
 * (the CAS already awaited) at once, through a transaction client (no $transaction) delayed.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import type { PrismaClient } from '../../../../../generated/prisma-postgres';
import { releaseThemeSlot } from '../theme-active-set';
import {
  AFTER_COMMIT_WAKE_DELAY_MS,
  onAutoRunWake,
  resetAutoRunWake,
} from '../../wake/auto-run-wake';

const row = {
  themeId: 1,
  currentTaskId: 7,
  companionTasksJson: null,
  status: 'running',
  enabled: true,
};

function client(withTransaction: boolean): PrismaClient {
  const base = {
    themeAutoRun: {
      findFirst: async () => row,
      updateMany: async () => ({ count: 1 }),
      update: async () => row,
    },
  };
  return (withTransaction ? { ...base, $transaction: async () => [] } : base) as never;
}

afterEach(() => resetAutoRunWake());

describe('releaseThemeSlot wake', () => {
  test('inside a transaction (no $transaction on the client) nothing wakes before the commit', async () => {
    let wakes = 0;
    onAutoRunWake(() => void wakes++);
    await releaseThemeSlot(client(false), 1, 7, 'released');
    expect(wakes).toBe(0);
    await new Promise((r) => setTimeout(r, AFTER_COMMIT_WAKE_DELAY_MS + 100));
    expect(wakes).toBe(1);
  });

  test('through the plain client the wake is immediate', async () => {
    let wakes = 0;
    onAutoRunWake(() => void wakes++);
    await releaseThemeSlot(client(true), 1, 7, 'released');
    expect(wakes).toBe(1);
  });
});
