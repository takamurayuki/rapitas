/**
 * enrolled-parallel.no-repo-change.test
 *
 * Task 1830 case table for a slot holder without a re-check mark, run through
 * guardParallelRecheck with the real pair judge: a plan declaring no repository
 * change starts beside an earlier task, a plan that merely names no files is
 * still held, and a contradictory declaration is recorded in the hold.
 *
 * Run on its own: bun's mock.module is process-global.
 */
import { describe, test, expect, mock, beforeEach } from 'bun:test';

const noop = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
mock.module('../../../../../../config/logger', () => ({
  logger: noop,
  createLogger: () => noop,
  getBackendLogFilePath: () => '/tmp/backend.log',
}));
// Mode settings fall back to the built-in defaults instead of opening a real database.
mock.module('../../../../../../config/database', () => ({ prisma: {} }));
mock.module('../../../../../observability', () => ({ logCycleEvent: () => {} }));

const { makeSlotWorld, plan } = await import('./slot-fake.test-support');
const { guardParallelRecheck } = await import('../../recheck/recheck-gate');
const { resetRecheckHoldState } = await import('../../recheck/recheck-state');

const RUNNING_FILE = 'src/alpha/a.ts';
const declared = (files: string[], mark = true) =>
  `\`\`\`json:plan-declaration\n${JSON.stringify({
    version: 1,
    files,
    ...(mark ? { repositoryChanges: 'none' } : {}),
  })}\n\`\`\`\n`;

let w: ReturnType<typeof makeSlotWorld>;
const run = () =>
  guardParallelRecheck(
    20,
    { role: 'implementer', nextStatus: 'in_progress' } as never,
    { themeId: 1, theme: { workingDirectory: null } },
    'plan_approved' as never,
    'standard',
    w.deps,
  );
const held = () => w.rows(20, 'parallel_recheck_held') as Array<{ reason: string; detail: string }>;

beforeEach(() => {
  resetRecheckHoldState();
  w = makeSlotWorld();
});

describe('no repository change', () => {
  test.each([
    ['mark, empty files', declared([]), plan(RUNNING_FILE)],
    [
      'mark, prose naming the running file',
      `${plan(RUNNING_FILE)}\n${declared([])}`,
      plan(RUNNING_FILE),
    ],
    ['mark, earlier task without a plan', declared([]), null],
    ['ordinary plan, earlier task declares no change', plan('src/beta/b.ts'), declared([])],
  ])('%s → starts', async (_name, candidate, active) => {
    w.plans[20] = candidate;
    w.plans[10] = active;
    expect(await run()).toEqual({ done: false });
    expect(held()).toEqual([]);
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
    expect(held().map((m) => m.reason)).toEqual([reason]);
    expect(held()[0].detail.includes('repositoryChanges')).toBe(noted);
  });

  test('a hold ends once the plan declares no change', async () => {
    w.plans[20] = '# plan';
    expect((await run()).done).toBe(true);
    w.clock += 1_000;
    w.plans[20] = declared([]);
    expect(await run()).toEqual({ done: false });
    expect(w.rows(20, 'parallel_recheck_passed')).toHaveLength(1);
  });
});
