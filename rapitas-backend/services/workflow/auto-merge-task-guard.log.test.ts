/**
 * Task 1660 — canContinueAutoMerge logs why it withheld a merge, once per
 * reason: the same reason on later ticks is not repeated, a changed reason
 * (including a changed CI-repair sub-reason) is logged again, and so is a
 * reason that returns after the guard once let the task through.
 * Task 1752 — a ci_repair_unsettled refusal is warned and kept as an
 * `auto_merge_held` transition, once per repair round and reason.
 *
 * Run this file on its own: bun's mock.module is process-global.
 */
import { expect, mock, test } from 'bun:test';

interface Entry {
  level: 'info' | 'warn';
  fields: { taskId?: number; reason?: string; err?: unknown };
}
const logs: Entry[] = [];
mock.module('../../config/logger', () => ({
  createLogger: () => ({
    info: (fields: Entry['fields']) => logs.push({ level: 'info', fields }),
    warn: (fields: Entry['fields']) => logs.push({ level: 'warn', fields }),
    error() {},
    debug() {},
  }),
}));

interface Row {
  taskId: number;
  cause: string;
  createdAt: Date;
  metadata?: string | null;
}
let rows: Row[] = [];
let clock = 0;
const add = (taskId: number, cause: string) =>
  rows.push({ taskId, cause, createdAt: new Date(1_700_000_000_000 + ++clock * 1000) });
const taskRow = mock(async () => ({
  status: 'in-progress',
  themeId: 1 as number | null,
  workflowStatus: 'verify_done',
}));
const run = mock(async () => ({ enabled: true, status: 'running' }));
const execution = mock(async () => ({ id: 1, status: 'running', startedAt: null }));
type Where = {
  taskId: number;
  cause?: string | { in: string[] };
  createdAt?: { gt?: Date; gte?: Date };
};
const match = (w: Where) =>
  rows
    .filter((r) => r.taskId === w.taskId)
    .filter((r) =>
      w.cause == null
        ? true
        : typeof w.cause === 'string'
          ? r.cause === w.cause
          : w.cause.in.includes(r.cause),
    )
    .filter((r) => !w.createdAt?.gte || r.createdAt >= w.createdAt.gte)
    .filter((r) => !w.createdAt?.gt || r.createdAt > w.createdAt.gt)
    .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
    .map((r) => ({ ...r, metadata: r.metadata ?? null }));
// Switches for the hold-record tests: a slow / failing duplicate lookup, a failing write.
let heldReadGate: Promise<void> | null = null;
let failHeldRead = false;
let failCreate = false;
mock.module('../../config/database', () => ({
  prisma: {
    task: { findUnique: taskRow },
    themeAutoRun: { findFirst: run },
    agentExecution: { findFirst: execution },
    workflowTransition: {
      findFirst: async (a: { where: Where }) => match(a.where)[0] ?? null,
      findMany: async (a: { where: Where }) => {
        if (a.where.cause === 'auto_merge_held') {
          if (failHeldRead) throw new Error('read failed');
          const found = match(a.where);
          await heldReadGate;
          return found;
        }
        return match(a.where);
      },
      create: async (a: { data: { taskId: number; cause: string; metadata: string } }) => {
        if (failCreate) throw new Error('write failed');
        add(a.data.taskId, a.data.cause);
        rows[rows.length - 1].metadata = a.data.metadata;
      },
    },
  },
}));

// Mirrors every export: bun replaces the whole module.
let checkState: 'pass' | 'fail' = 'fail';
mock.module('./auto-merge-checks', () => ({
  blockingChecks: () => null,
  ghPath: () => 'gh',
  evaluateAutoMergeChecks: () => checkState,
  readPrChecks: async () => [],
  readMergeState: async () => 'BLOCKED',
  readPrState: async () => 'OPEN',
  updatePrBranch: async () => false,
  readHeadSha: async () => 'head-1',
  readIsDraft: async () => false,
}));

const { canContinueAutoMerge } = await import('./auto-merge-task-guard');
const { recordGuardRefusal } = await import('./auto-merge-steps/hold-record');
// Only the guard's entries carry `reason`; publication-cancellation-guard logs its own warn.
const guardLogs = (taskId: number) =>
  logs.filter((l) => l.fields.taskId === taskId && l.fields.reason !== undefined);
const reasonsFor = (taskId: number) => guardLogs(taskId).map((l) => l.fields.reason);

test('the same reason is logged once; a different reason is logged again', async () => {
  run.mockResolvedValueOnce({ enabled: false, status: 'idle' });
  run.mockResolvedValueOnce({ enabled: false, status: 'idle' });
  expect(await canContinueAutoMerge(101)).toBe(false);
  expect(await canContinueAutoMerge(101)).toBe(false);
  expect(reasonsFor(101)).toEqual(['auto_run_off:disabled']);
  execution.mockResolvedValueOnce({ id: 2, status: 'cancelled', startedAt: null });
  expect(await canContinueAutoMerge(101)).toBe(false);
  expect(reasonsFor(101)).toEqual(['auto_run_off:disabled', 'execution_cancelled']);
});

test('a CI-repair round stopped by the record logs its sub-reason, and again when it changes', async () => {
  add(102, 'verify_awaiting_required_merge');
  add(102, 'ci_repair');
  add(102, 'ci_repair_publish_failed');
  expect(await canContinueAutoMerge(102)).toBe(false);
  expect(await canContinueAutoMerge(102)).toBe(false);
  expect(reasonsFor(102)).toEqual(['ci_repair_unsettled:publish_failed']);
  rows = rows.filter((r) => r.cause !== 'ci_repair_publish_failed');
  add(102, 'file_saved:verify');
  expect(await canContinueAutoMerge(102)).toBe(false);
  expect(reasonsFor(102)).toEqual([
    'ci_repair_unsettled:publish_failed',
    'ci_repair_unsettled:verify_saved',
  ]);
  expect(guardLogs(102).every((l) => l.level === 'warn')).toBe(true);
});

test('after the guard lets the task through, the same reason is logged again', async () => {
  run.mockResolvedValueOnce({ enabled: false, status: 'idle' });
  expect(await canContinueAutoMerge(103)).toBe(false);
  expect(await canContinueAutoMerge(103)).toBe(true);
  run.mockResolvedValueOnce({ enabled: false, status: 'idle' });
  expect(await canContinueAutoMerge(103)).toBe(false);
  expect(reasonsFor(103)).toEqual(['auto_run_off:disabled', 'auto_run_off:disabled']);
});

test('a landed-merge call and a merge call keep separate last reasons', async () => {
  run.mockResolvedValue({ enabled: false, status: 'idle' });
  expect(await canContinueAutoMerge(104)).toBe(false);
  expect(await canContinueAutoMerge(104, { mergeLanded: true })).toBe(true);
  expect(await canContinueAutoMerge(104)).toBe(false);
  expect(reasonsFor(104)).toEqual(['auto_run_off:disabled']);
  run.mockResolvedValue({ enabled: true, status: 'running' });
});

test('a DB failure is logged as guard_error at warn, once', async () => {
  taskRow.mockRejectedValueOnce(new Error('db unavailable'));
  taskRow.mockRejectedValueOnce(new Error('db unavailable'));
  expect(await canContinueAutoMerge(105)).toBe(false);
  expect(await canContinueAutoMerge(105)).toBe(false);
  const entries = guardLogs(105);
  expect(entries.map((l) => [l.level, l.fields.reason])).toEqual([['warn', 'guard_error']]);
  expect(entries[0].fields.err).toBeInstanceOf(Error);
});

test('an allowed merge logs nothing', async () => {
  expect(await canContinueAutoMerge(106)).toBe(true);
  expect(reasonsFor(106)).toEqual([]);
});

// Task 1666: the reason names the state that withheld the merge.
test('an enabled but stopped theme logs its status once, and again when it changes', async () => {
  run.mockResolvedValueOnce({ enabled: true, status: 'paused_user' });
  run.mockResolvedValueOnce({ enabled: true, status: 'paused_user' });
  run.mockResolvedValueOnce({ enabled: true, status: 'stopping' });
  for (let i = 0; i < 3; i++) expect(await canContinueAutoMerge(107)).toBe(false);
  expect(reasonsFor(107)).toEqual(['auto_run_off:paused_user', 'auto_run_off:stopping']);
});

// Task 1752: the record must not depend on the PR's checks being green.
const NO_HOLD = 'ci_repair_unsettled:no_hold';
const held = (taskId: number) =>
  rows
    .filter((r) => r.taskId === taskId && r.cause === 'auto_merge_held')
    .map((r) => JSON.parse(r.metadata ?? '{}') as Record<string, unknown>);
const warnsFor = (taskId: number) => guardLogs(taskId).filter((l) => l.level === 'warn').length;

// The watcher's order: the guard refuses, then recordGuardRefusal reads the checks.
async function watcherPass(taskId: number): Promise<void> {
  let reason = '';
  expect(await canContinueAutoMerge(taskId, { onRefuse: (r) => (reason = r) })).toBe(false);
  await recordGuardRefusal({ taskId, prNumber: 7, cwd: 'unused' }, new Set(), reason);
}

test('a failing-checks pass keeps the reason as a warn and one transition', async () => {
  add(201, 'ci_repair');
  checkState = 'fail';
  await watcherPass(201);
  expect(guardLogs(201).map((l) => [l.level, l.fields.reason])).toEqual([['warn', NO_HOLD]]);
  expect(held(201)).toEqual([{ reason: NO_HOLD, source: 'canContinueAutoMerge' }]);
});

test('a green pass keeps both the guard record and the CI-green record', async () => {
  add(202, 'ci_repair');
  checkState = 'pass';
  await watcherPass(202);
  await watcherPass(202);
  checkState = 'fail';
  expect(held(202).map((m) => [m.reason, m.headSha])).toEqual([
    [NO_HOLD, undefined],
    [NO_HOLD, 'head-1'],
  ]);
});

test('one record per round and reason; a new reason or a new round adds one', async () => {
  add(203, 'ci_repair');
  await canContinueAutoMerge(203);
  await canContinueAutoMerge(203);
  expect([held(203).length, warnsFor(203)]).toEqual([1, 1]);
  add(203, 'verify_awaiting_required_merge');
  add(203, 'file_saved:verify');
  await canContinueAutoMerge(203);
  expect(held(203).map((m) => m.reason)).toEqual([NO_HOLD, 'ci_repair_unsettled:reverify_pending']);
  // A new round the guard never passed in between, ending in the same reason.
  rows = rows.filter((r) => r.cause !== 'verify_awaiting_required_merge');
  add(203, 'ci_repair');
  await canContinueAutoMerge(203);
  expect(held(203).map((m) => m.reason)).toEqual([
    NO_HOLD,
    'ci_repair_unsettled:reverify_pending',
    NO_HOLD,
  ]);
  add(203, 'ci_repair');
  await canContinueAutoMerge(203);
  expect([held(203).length, warnsFor(203)]).toEqual([4, 4]);
});

test('a record stamped at the same instant as the new round belongs to the old one', async () => {
  add(204, 'ci_repair');
  await canContinueAutoMerge(204);
  const record = rows.find((r) => r.taskId === 204 && r.cause === 'auto_merge_held')!;
  rows.find((r) => r.taskId === 204 && r.cause === 'ci_repair')!.createdAt = record.createdAt;
  await canContinueAutoMerge(204);
  expect(held(204).length).toBe(2);
});

test('two overlapping calls write one record', async () => {
  add(205, 'ci_repair');
  let release = () => {};
  heldReadGate = new Promise<void>((resolve) => (release = resolve));
  const both = Promise.all([canContinueAutoMerge(205), canContinueAutoMerge(205)]);
  await Bun.sleep(20);
  release();
  expect(await both).toEqual([false, false]);
  heldReadGate = null;
  expect(held(205).length).toBe(1);
});

test('a failed duplicate lookup still refuses and the next pass records', async () => {
  add(206, 'ci_repair');
  failHeldRead = true;
  expect(await canContinueAutoMerge(206)).toBe(false);
  failHeldRead = false;
  expect(held(206)).toEqual([]);
  expect(logs.some((l) => l.level === 'warn' && l.fields.err && l.fields.taskId === 206)).toBe(
    true,
  );
  expect(await canContinueAutoMerge(206)).toBe(false);
  expect(held(206).length).toBe(1);
});

test('a failed write neither throws nor changes the verdict', async () => {
  add(207, 'ci_repair');
  failCreate = true;
  expect(await canContinueAutoMerge(207)).toBe(false);
  failCreate = false;
  expect(held(207)).toEqual([]);
  expect(await canContinueAutoMerge(207)).toBe(false);
  expect(held(207).length).toBe(1);
});

test('other refusal reasons stay at info and write no transition', async () => {
  run.mockResolvedValueOnce({ enabled: false, status: 'idle' });
  expect(await canContinueAutoMerge(208)).toBe(false);
  expect(guardLogs(208).map((l) => l.level)).toEqual(['info']);
  expect(held(208)).toEqual([]);
});
