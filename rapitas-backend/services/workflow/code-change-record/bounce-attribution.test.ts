/**
 * bounce-attribution.test
 *
 * Bounces split by what the previous implementer run did to the code: the pure
 * attribution, and the reads against a real SQLite database whose records are
 * written by the production recorder.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { REVIEW_COST_COMMAND } from '../../agents/review-cost-rows';
import { db, disposeHarness, runSegment, seed, write } from './code-change-record.test-harness';
import type { ImplementerRun } from './bounce-attribution';

const { formatCodeChangeLine, loadImplementerRuns, summarizeCodeChange } =
  await import('./bounce-attribution');

afterAll(disposeHarness);

const at = (minute: number) => new Date(Date.UTC(2026, 10, 29, 0, minute));
const record = (changedFiles: string[]) =>
  JSON.stringify([
    {
      type: 'code_change',
      version: 1,
      changedFiles,
      changedFileCount: changedFiles.length,
      incomplete: false,
      open: false,
      logSequence: 0,
      executionTimeMs: 10,
    },
  ]);

function run(id: number, taskId: number, minute: number, artifacts: string | null): ImplementerRun {
  return { id, taskId, createdAt: at(minute), artifacts, executionTimeMs: 10 };
}
const all = () => true;
const bounce = (taskId: number | null, minute: number) => ({ taskId, createdAt: at(minute) });
const zero = { afterChanged: 0, afterUnchanged: 0, afterUnknown: 0, noImplementerRun: 0 };

describe('summarizeCodeChange', () => {
  test('splits bounces into four groups that sum to the total', () => {
    const runs = [run(1, 1, 1, record(['a.ts'])), run(2, 2, 1, record([])), run(3, 3, 1, null)];
    const bounces = [bounce(1, 5), bounce(2, 5), bounce(3, 5), bounce(4, 5), bounce(null, 5)];
    const r = summarizeCodeChange(bounces, runs, all);
    expect(r.bounces).toEqual({
      afterChanged: 1,
      afterUnchanged: 1,
      afterUnknown: 1,
      noImplementerRun: 2,
    });
    expect(Object.values(r.bounces).reduce((a, b) => a + b, 0)).toBe(bounces.length);
    expect(r.unchangedRuns).toBe(1);
  });

  test('a run without a record is unknown, never changed or unchanged', () => {
    const old = [run(1, 1, 1, null), run(2, 2, 1, '[]'), run(3, 3, 1, 'broken')];
    const r = summarizeCodeChange([bounce(1, 2), bounce(2, 2), bounce(3, 2)], old, all);
    expect(r.bounces).toEqual({ ...zero, afterUnknown: 3 });
    expect(r.unchangedRuns).toBe(0);
  });

  test('takes the latest run at or before the bounce; ties go to the larger id', () => {
    const runs = [
      run(2, 1, 5, record([])),
      run(1, 1, 5, record(['a.ts'])),
      run(3, 1, 9, record(['b.ts'])),
    ];
    expect(summarizeCodeChange([bounce(1, 5)], runs, all).bounces).toEqual({
      ...zero,
      afterUnchanged: 1,
    });
    // A run that started after the bounce is not "the previous run".
    expect(summarizeCodeChange([bounce(1, 4)], runs, all).bounces).toEqual({
      ...zero,
      noImplementerRun: 1,
    });
  });

  test('a run before the window still attributes, but is not counted as a window run', () => {
    const r = summarizeCodeChange([bounce(1, 30)], [run(1, 1, 1, record([]))], (d) => d >= at(10));
    expect(r.bounces).toEqual({ ...zero, afterUnchanged: 1 });
    expect(r.unchangedRuns).toBe(0);
  });

  test('no bounces still counts the zero-change runs', () => {
    const r = summarizeCodeChange([], [run(1, 1, 1, record([]))], all);
    expect(r).toEqual({ bounces: zero, unchangedRuns: 1 });
  });

  test('the answer line names every group', () => {
    const line = formatCodeChangeLine({
      bounces: { afterChanged: 1, afterUnchanged: 2, afterUnknown: 3, noImplementerRun: 4 },
      unchangedRuns: 5,
    });
    expect(line).toBe(
      'コードを変えた回の後 1件、変えずに終わった回の後 2件、不明 3件、実装の実行なし 4件／変更0件で終わった実装の実行 5件',
    );
  });
});

describe('loadImplementerRuns (real SQLite)', () => {
  let changed: Awaited<ReturnType<typeof seed>>;
  let unchanged: Awaited<ReturnType<typeof seed>>;
  let unrecorded: Awaited<ReturnType<typeof seed>>;
  const since = new Date(Date.now() - 3_600_000);
  const taskOf = async (sessionId: number) =>
    (
      await db.agentSession.findUniqueOrThrow({
        where: { id: sessionId },
        select: { config: { select: { taskId: true } } },
      })
    ).config.taskId;

  beforeAll(async () => {
    changed = await seed();
    await runSegment(changed, { work: () => write(changed.repo, 'kept.ts') });
    unchanged = await seed();
    await runSegment(unchanged);
    unrecorded = await seed();
  }, 60_000);

  const summarize = async (executions: Array<{ sessionId: number }>) => {
    const taskIds = await Promise.all(executions.map((e) => taskOf(e.sessionId)));
    const runs = await loadImplementerRuns(db, { taskIds, since });
    const later = new Date(Date.now() + 60_000);
    return summarizeCodeChange(
      taskIds.map((taskId) => ({ taskId, createdAt: later })),
      runs,
      all,
    );
  };

  test('tells zero changes, changes and no record apart', async () => {
    const r = await summarize([changed, unchanged, unrecorded]);
    expect(r.bounces).toEqual({
      afterChanged: 1,
      afterUnchanged: 1,
      afterUnknown: 1,
      noImplementerRun: 0,
    });
    expect(r.unchangedRuns).toBe(1);
  });

  test('review cost rows and other roles never become the previous run', async () => {
    await db.agentExecution.create({
      data: { sessionId: changed.sessionId, command: REVIEW_COST_COMMAND, status: 'completed' },
    });
    const taskId = await taskOf(unchanged.sessionId);
    const config = await db.developerModeConfig.findUniqueOrThrow({ where: { taskId } });
    const verifier = await db.agentSession.create({
      data: { configId: config.id, mode: 'workflow-verifier' },
    });
    await db.agentExecution.create({
      data: { sessionId: verifier.id, command: 'execute', status: 'completed' },
    });
    const r = await summarize([changed, unchanged, unrecorded]);
    expect(r.bounces).toEqual({
      afterChanged: 1,
      afterUnchanged: 1,
      afterUnknown: 1,
      noImplementerRun: 0,
    });
    expect(r.unchangedRuns).toBe(1);
  });

  test('reads runs older than the window for the bounced tasks only, each once', async () => {
    const future = new Date(Date.now() + 3_600_000);
    const taskId = await taskOf(changed.sessionId);
    const runs = await loadImplementerRuns(db, { taskIds: [taskId, taskId], since: future });
    expect(runs.map((r) => r.id)).toEqual([changed.id]);
    expect(await loadImplementerRuns(db, { taskIds: [], since: future })).toEqual([]);
  });

  test('a task list beyond the SQLite parameter limit is read in batches', async () => {
    const taskId = await taskOf(changed.sessionId);
    const taskIds = [...Array.from({ length: 2500 }, (_, i) => 100_000 + i), taskId];
    const future = new Date(Date.now() + 3_600_000);
    const runs = await loadImplementerRuns(db, { taskIds, since: future });
    expect(runs.map((r) => r.id)).toEqual([changed.id]);
  });
});
