/**
 * selection-reuse.aging.test
 *
 * Task 1820: a refusal stored before a candidate aged is not returned once the candidate has
 * crossed the threshold (the fingerprint holds no clock); afterwards the new result is reused again.
 */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import type { PrismaClient } from '../../../../../generated/prisma-postgres';
import { resetSelectionReuse, selectWithReuse } from '../selection-reuse-cache';
import { noOpponentReuseContext } from '../selection-reuse-types';
import { noteCandidatesSeen, resetWaitAging } from '../../auto-run-wait-aging';

const prisma = {
  task: { findMany: async () => [] },
  workflowFile: { findMany: async () => [] },
  taskDependency: { findMany: async () => [] },
  theme: {
    findUnique: async () => ({ id: 1, workingDirectory: 'C:/Projects/rapitas' }),
    findMany: async () => [{ id: 1, workingDirectory: 'C:/Projects/rapitas' }],
  },
  userSettings: { findFirst: async () => ({ workflowDisabledGlobally: false }) },
  workflowQueueItem: { findMany: async () => [] },
} as unknown as PrismaClient;

const input = {
  themeId: 1,
  role: 'head' as const,
  order: 'priority' as const,
  skipIds: [],
  globalActive: 0,
  successRate: null,
  opponents: [],
  cwd: null,
  scope: undefined,
};
const THRESHOLD = 2_700_000;
let now = 0;
let runs = 0;
const call = () =>
  selectWithReuse(prisma, {
    input,
    context: noOpponentReuseContext(),
    run: async () => {
      runs++;
      return { found: false, reason: 'parallel_conflict' as const, rejected: [] };
    },
  });

beforeEach(() => {
  now = 1_000_000;
  runs = 0;
  resetSelectionReuse();
  resetWaitAging(() => now);
});
afterEach(() => resetWaitAging());

test('an unchanged fingerprint is reused until a candidate ages, judged once more then, reused again', async () => {
  noteCandidatesSeen(1, [{ id: 7, priority: 'high' }]);
  await call();
  await call();
  expect(runs).toBe(1);
  now += THRESHOLD - 1;
  await call();
  expect(runs).toBe(1); // one ms before the threshold
  now += 1;
  await call();
  expect(runs).toBe(2); // crossed the threshold
  await call();
  await call();
  expect(runs).toBe(2); // the new result is reused again
});

test('a medium candidate never forces a re-judgement', async () => {
  noteCandidatesSeen(1, [{ id: 7, priority: 'medium' }]);
  await call();
  now += THRESHOLD * 3;
  await call();
  expect(runs).toBe(1);
});

test('nothing waiting: the cache behaves as before', async () => {
  await call();
  await call();
  expect(runs).toBe(1);
});

test('head and companion keep separate entries: each is judged again once after the threshold', async () => {
  const counts = { head: 0, companion: 0 };
  const callAs = (role: 'head' | 'companion') =>
    selectWithReuse(prisma, {
      input: { ...input, role },
      context: noOpponentReuseContext(),
      run: async () => {
        counts[role]++;
        return { found: false, reason: 'parallel_conflict' as const, rejected: [] };
      },
    });
  noteCandidatesSeen(1, [{ id: 7, priority: 'high' }]);
  await callAs('head');
  await callAs('companion');
  now += THRESHOLD;
  await callAs('head'); // takes the head's mark
  await callAs('companion'); // must not be left with the stale refusal
  expect(counts).toEqual({ head: 2, companion: 2 });
  await callAs('head');
  await callAs('companion');
  expect(counts).toEqual({ head: 2, companion: 2 }); // reused again
});
