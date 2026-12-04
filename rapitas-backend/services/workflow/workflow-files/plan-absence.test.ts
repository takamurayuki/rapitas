/**
 * plan-absence tests (task 1728)
 *
 * Absence is true only when every read succeeded and found nothing; each
 * failure branch must answer false.
 */
import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

type Query = () => Promise<unknown>;
let planQuery: Query;
let taskQuery: Query;
mock.module('../../../config', () => ({
  prisma: {
    workflowFile: { findUnique: () => planQuery() },
    task: { findUnique: () => taskQuery() },
  },
}));

const { isPlanConfirmedAbsent } = await import('./plan-absence');

const dataDir = mkdtempSync(join(tmpdir(), 'rapitas-plan-absence-unit-'));
const previousDataDir = process.env.RAPITAS_DATA_DIR;
process.env.RAPITAS_DATA_DIR = dataDir;
afterAll(() => {
  if (previousDataDir === undefined) delete process.env.RAPITAS_DATA_DIR;
  else process.env.RAPITAS_DATA_DIR = previousDataDir;
  rmSync(dataDir, { recursive: true, force: true });
});

/** Legacy plan.md path for category 3 / theme 4 / task 7. */
const legacyDir = join(dataDir, 'workflows', '3', '4', '7');
const failing: Query = async () => {
  throw new Error('database is unavailable');
};

beforeEach(() => {
  planQuery = async () => null;
  taskQuery = async () => ({ themeId: 4, theme: { categoryId: 3 } });
});
afterEach(() => {
  rmSync(join(dataDir, 'workflows'), { recursive: true, force: true });
});

describe('isPlanConfirmedAbsent', () => {
  test('is true when there is no row, the task resolves and no legacy file exists', async () => {
    expect(await isPlanConfirmedAbsent(7)).toBe(true);
  });

  test('is true for a task without theme or category', async () => {
    taskQuery = async () => ({ themeId: null, theme: null });
    expect(await isPlanConfirmedAbsent(7)).toBe(true);
  });

  test.each([
    ['a plan row', async () => ({ taskId: 7, content: 'plan' })],
    ['an empty plan row', async () => ({ taskId: 7, content: '' })],
    ['a failing plan query', failing],
  ] as Array<[string, Query]>)('is false for %s', async (_label, query) => {
    planQuery = query;
    expect(await isPlanConfirmedAbsent(7)).toBe(false);
  });

  test.each([
    ['a missing task', async () => null],
    ['a failing task query', failing],
  ] as Array<[string, Query]>)('is false for %s', async (_label, query) => {
    taskQuery = query;
    expect(await isPlanConfirmedAbsent(7)).toBe(false);
  });

  test('is false when a legacy plan.md exists', async () => {
    mkdirSync(legacyDir, { recursive: true });
    writeFileSync(join(legacyDir, 'plan.md'), 'old plan');
    expect(await isPlanConfirmedAbsent(7)).toBe(false);
  });

  test('is false when the legacy plan.md cannot be read (not ENOENT)', async () => {
    mkdirSync(join(legacyDir, 'plan.md'), { recursive: true });
    expect(await isPlanConfirmedAbsent(7)).toBe(false);
  });
});
