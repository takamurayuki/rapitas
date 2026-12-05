/**
 * selection-reuse.parked.test
 *
 * Task 1600: a "nothing selectable" result that refused a parked candidate is
 * never reused. The wait can end by time alone (an operator hold, the overlap
 * ceiling) — nothing the fingerprint reads changes then — so reusing it would
 * keep the slot empty after the wait is over. An ordinary refusal is still
 * reused, which shows the fake fingerprint below is readable.
 */
import { beforeEach, describe, expect, test } from 'bun:test';
import type { PrismaClient } from '../../../../../generated/prisma-postgres';
import { resetSelectionReuse, selectWithReuse } from '../selection-reuse-cache';
import { noOpponentReuseContext } from '../selection-reuse-types';
import type { SelectionResult } from '../../auto-run-selection-types';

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

async function runTwice(result: SelectionResult): Promise<number> {
  let runs = 0;
  const call = () =>
    selectWithReuse(prisma, {
      input,
      context: noOpponentReuseContext(),
      run: async () => {
        runs++;
        return structuredClone(result);
      },
    });
  await call();
  await call();
  return runs;
}

beforeEach(() => resetSelectionReuse());

describe('selectWithReuse — refusals of parked candidates', () => {
  test('an ordinary refusal is stored and reused (the fake fingerprint reads)', async () => {
    expect(
      await runTwice({
        found: false,
        reason: 'parallel_conflict',
        rejected: [{ taskId: 21, reason: 'file_overlap', detail: 'a.ts' }],
      }),
    ).toBe(1);
  });

  test('a refusal naming a parked wait is judged again every time', async () => {
    expect(
      await runTwice({
        found: false,
        reason: 'parallel_conflict',
        rejected: [{ taskId: 20, reason: 'parked_still_held', detail: 'operator: hold' }],
      }),
    ).toBe(2);
  });
});
