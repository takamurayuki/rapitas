/**
 * recheck-gate.no-repo-change.test
 *
 * Task 1830 case table for the marked companions' re-check: a plan declaring no
 * repository change is not held beside a running task, a plan that merely names
 * no files still is, and a contradictory declaration is recorded in the hold.
 *
 * Run on its own: bun's mock.module is process-global.
 */
import { describe, test, expect, mock, beforeEach } from 'bun:test';
import {
  newWorld,
  gateDeps,
  mark,
  plan,
  rowsOf,
  runningSet,
  IMPLEMENTER,
  THEME1,
  type World,
} from './recheck-fake.test-support';

mock.module('../../../../../../config/logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
}));
mock.module('../../../../../observability', () => ({ logCycleEvent: () => {} }));

const { guardParallelRecheck } = await import('../recheck-gate');
const { resetRecheckHoldState } = await import('../recheck-state');

const RUNNING_FILE = 'rapitas-backend/services/alpha/a.ts';
const declared = (files: string[], mark_ = true) =>
  `\`\`\`json:plan-declaration\n${JSON.stringify({
    version: 1,
    files,
    ...(mark_ ? { repositoryChanges: 'none' } : {}),
  })}\n\`\`\`\n`;

let w: World;
const run = (options = {}) =>
  guardParallelRecheck(
    20,
    IMPLEMENTER,
    THEME1,
    'plan_approved' as never,
    'standard',
    gateDeps(w),
    options,
  );
const heldMeta = () =>
  rowsOf(w, 20, 'parallel_recheck_held').map(
    (r) => JSON.parse(r.metadata) as { reason: string; detail: string },
  );

beforeEach(() => {
  resetRecheckHoldState();
  w = newWorld();
  w.sets[1] = runningSet(10, 20);
  mark(w, 20, 5_000);
  w.plans[10] = plan(RUNNING_FILE);
});

describe('no repository change', () => {
  test.each([
    ['mark, empty files', declared([]), plan(RUNNING_FILE)],
    [
      'mark, prose naming the running file',
      `${plan(RUNNING_FILE)}\n${declared([])}`,
      plan(RUNNING_FILE),
    ],
    ['mark, running task without a plan', declared([]), null],
    ['ordinary plan, running task declares no change', plan('src/beta/b.ts'), declared([])],
  ])('%s → proceeds', async (_name, candidate, active) => {
    w.plans[20] = candidate;
    w.plans[10] = active;
    expect(await run()).toEqual({ done: false });
    expect(rowsOf(w, 20, 'parallel_recheck_passed')).toHaveLength(1);
    expect(heldMeta()).toEqual([]);
  });

  test.each([
    ['no mark, empty files', declared([], false), 'candidate_files_missing', false],
    ['no mark, no declaration', '# plan', 'candidate_files_missing', false],
    ['no plan at all', null, 'candidate_files_missing', false],
    ['mark with a workflow record', declared(['verify.md']), 'candidate_files_missing', true],
    ['mark with the running file', declared([RUNNING_FILE]), 'file_overlap', true],
  ])('%s → held (%s)', async (_name, candidate, reason, noted) => {
    w.plans[20] = candidate;
    expect((await run()).done).toBe(true);
    expect(heldMeta().map((m) => m.reason)).toEqual([reason]);
    expect(heldMeta()[0].detail.includes('repositoryChanges')).toBe(noted);
  });

  test('a stated dependency on the running task still holds', async () => {
    w.plans[20] = declared([]);
    w.tasks[20] = { description: '#10 の完了後に実施する' };
    expect((await run()).done).toBe(true);
    expect(heldMeta().map((m) => m.reason)).toEqual(['dependency_text']);
  });

  test('a lost theme slot still holds', async () => {
    w.plans[20] = declared([]);
    w.sets[1] = runningSet(10);
    expect((await run()).done).toBe(true);
    expect(heldMeta().map((m) => m.reason)).toEqual(['not_enrolled']);
  });

  test('a manual run with nothing running behaves as before without the mark', async () => {
    w.plans[20] = '# plan';
    w.sets[1] = runningSet(null);
    expect(await run({ requireEnrollment: false })).toEqual({ done: false });
    expect(rowsOf(w, 20, 'parallel_recheck_passed')).toEqual([]);
  });

  test('evaluating twice writes one passed row', async () => {
    w.plans[20] = declared([]);
    await run();
    await run();
    expect(rowsOf(w, 20, 'parallel_recheck_passed')).toHaveLength(1);
  });
});
