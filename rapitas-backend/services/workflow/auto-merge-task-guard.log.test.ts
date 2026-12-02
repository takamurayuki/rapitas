/**
 * Task 1660 — canContinueAutoMerge logs why it withheld a merge, once per
 * reason: the same reason on later ticks is not repeated, a changed reason
 * (including a changed CI-repair sub-reason) is logged again, and so is a
 * reason that returns after the guard once let the task through.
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
type Where = { taskId: number; cause?: string | { in: string[] }; createdAt?: { gte: Date } };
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
    .filter((r) => !w.createdAt || r.createdAt >= w.createdAt.gte)
    .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
    .map((r) => ({ ...r, metadata: null }));
mock.module('../../config/database', () => ({
  prisma: {
    task: { findUnique: taskRow },
    themeAutoRun: { findFirst: run },
    agentExecution: { findFirst: execution },
    workflowTransition: {
      findFirst: async (a: { where: Where }) => match(a.where)[0] ?? null,
      findMany: async (a: { where: Where }) => match(a.where),
    },
  },
}));

const { canContinueAutoMerge } = await import('./auto-merge-task-guard');
// Only the guard's entries carry `reason`; publication-cancellation-guard logs its own warn.
const guardLogs = (taskId: number) =>
  logs.filter((l) => l.fields.taskId === taskId && l.fields.reason !== undefined);
const reasonsFor = (taskId: number) => guardLogs(taskId).map((l) => l.fields.reason);

test('the same reason is logged once; a different reason is logged again', async () => {
  run.mockResolvedValueOnce({ enabled: false, status: 'idle' });
  run.mockResolvedValueOnce({ enabled: false, status: 'idle' });
  expect(await canContinueAutoMerge(101)).toBe(false);
  expect(await canContinueAutoMerge(101)).toBe(false);
  expect(reasonsFor(101)).toEqual(['auto_run_off']);
  execution.mockResolvedValueOnce({ id: 2, status: 'cancelled', startedAt: null });
  expect(await canContinueAutoMerge(101)).toBe(false);
  expect(reasonsFor(101)).toEqual(['auto_run_off', 'execution_cancelled']);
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
  expect(guardLogs(102).every((l) => l.level === 'info')).toBe(true);
});

test('after the guard lets the task through, the same reason is logged again', async () => {
  run.mockResolvedValueOnce({ enabled: false, status: 'idle' });
  expect(await canContinueAutoMerge(103)).toBe(false);
  expect(await canContinueAutoMerge(103)).toBe(true);
  run.mockResolvedValueOnce({ enabled: false, status: 'idle' });
  expect(await canContinueAutoMerge(103)).toBe(false);
  expect(reasonsFor(103)).toEqual(['auto_run_off', 'auto_run_off']);
});

test('a landed-merge call and a merge call keep separate last reasons', async () => {
  run.mockResolvedValue({ enabled: false, status: 'idle' });
  expect(await canContinueAutoMerge(104)).toBe(false);
  expect(await canContinueAutoMerge(104, { mergeLanded: true })).toBe(true);
  expect(await canContinueAutoMerge(104)).toBe(false);
  expect(reasonsFor(104)).toEqual(['auto_run_off']);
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
