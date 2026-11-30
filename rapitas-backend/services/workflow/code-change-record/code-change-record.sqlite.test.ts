/**
 * code-change-record.sqlite.test
 *
 * Drives the production order — recorder, agent run, saveExecutionResult, log
 * cleanup — against a real SQLite database and real git repositories, so that
 * "changed", "unchanged" and "unknown" are told apart across resumes.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import {
  db,
  disposeHarness,
  git,
  intercept,
  read,
  readCodeChange,
  runSegment,
  seed,
  write,
  type Execution,
} from './code-change-record.test-harness';

afterAll(disposeHarness);

const changed = (changedFileCount: number) => ({ kind: 'changed', changedFileCount });
const unchanged = { kind: 'unchanged' };
const unknown = { kind: 'unknown' };

const dirty = (e: Execution) => () => write(e.repo, 'kept.ts');
type Scenario = [string, (e: Execution) => Promise<void>, object];

const scenarios: Scenario[] = [
  ['no change', (e) => runSegment(e), unchanged],
  [
    'uncommitted and untracked count, ignored files do not',
    (e) =>
      runSegment(e, {
        work: () => ['kept.ts', 'new.ts', 'ignored.log'].forEach((f) => write(e.repo, f)),
      }),
    changed(2),
  ],
  [
    'a committed change counts',
    (e) =>
      runSegment(e, {
        work: () => {
          write(e.repo, 'kept.ts');
          git(e.repo, 'commit', '-q', '-am', 'during');
        },
      }),
    changed(1),
  ],
  [
    'resume without changes keeps the first segment although artifacts was overwritten',
    async (e) => {
      await runSegment(e, { work: dirty(e) });
      await runSegment(e);
    },
    changed(1),
  ],
  [
    'resume returning no artifacts keeps the first segment',
    async (e) => {
      await runSegment(e, { work: dirty(e) });
      await runSegment(e, { artifacts: false });
    },
    changed(1),
  ],
  [
    'resume counts the union of the segments',
    async (e) => {
      await runSegment(e, { work: dirty(e) });
      await runSegment(e, { work: () => ['kept.ts', 'b.ts'].forEach((f) => write(e.repo, f)) });
    },
    changed(2),
  ],
  [
    'a change reverted by a later segment still counts',
    async (e) => {
      await runSegment(e, { work: () => write(e.repo, 'extra.ts') });
      await runSegment(e, { work: () => rmSync(join(e.repo, 'extra.ts')) });
    },
    changed(1),
  ],
  [
    'a transient failed read at the start keeps the earlier change',
    async (e) => {
      await runSegment(e, { work: dirty(e) });
      let reads = 0;
      const findUnique = (args: never) =>
        (reads += 1) === 1
          ? Promise.reject(new Error('db down'))
          : db.agentExecution.findUnique(args);
      await runSegment(e, { prisma: intercept({ findUnique }) });
    },
    changed(1),
  ],
  [
    'a failed log query at the start keeps the earlier change',
    async (e) => {
      await runSegment(e, { work: dirty(e) });
      const agentExecutionLog = { findFirst: () => Promise.reject(new Error('db down')) };
      await runSegment(e, { prisma: { ...intercept({}), agentExecutionLog } });
    },
    changed(1),
  ],
  [
    'a record landing while the marker is written survives the result save',
    async (e) => {
      const record = { type: 'code_change', version: 1, changedFiles: ['late.ts'] };
      const late = { ...record, incomplete: false, open: false, logSequence: -1 };
      const artifacts = JSON.stringify([{ ...late, executionTimeMs: null }]);
      let injected = false;
      const updateMany = async (args: never) => {
        if (!injected) {
          injected = true;
          await db.agentExecution.update({ where: { id: e.id }, data: { artifacts } });
        }
        return db.agentExecution.updateMany(args);
      };
      await runSegment(e, { prisma: intercept({ updateMany }) });
    },
    changed(1),
  ],
  [
    'two segments without changes stay unchanged',
    async (e) => {
      await runSegment(e);
      await runSegment(e);
    },
    unchanged,
  ],
  [
    'a segment that was never closed makes a later zero unknown',
    async (e) => {
      await runSegment(e, { cleanup: false, save: false });
      await runSegment(e);
    },
    unknown,
  ],
  [
    'a result saved but never closed does not read as unchanged',
    async (e) => {
      await runSegment(e);
      await runSegment(e, { artifacts: false, cleanup: false });
    },
    unknown,
  ],
  [
    'resuming a row from before the record stays unknown',
    async (e) => {
      await db.agentExecution.update({ where: { id: e.id }, data: { executionTimeMs: 5 } });
      await db.agentExecutionLog.create({
        data: { executionId: e.id, logChunk: 'old', sequenceNumber: 0 },
      });
      await runSegment(e);
    },
    unknown,
  ],
  [
    'stopped before execute, after an unchanged segment',
    async (e) => {
      await runSegment(e);
      await runSegment(e, { stopped: true });
    },
    unchanged,
  ],
  ['stopped before execute on a first run', (e) => runSegment(e, { stopped: true }), unknown],
  [
    'worktree removed during the run',
    (e) => runSegment(e, { work: () => rmSync(e.repo, { recursive: true, force: true }) }),
    unknown,
  ],
  [
    'worktree removed during a resume keeps the earlier change',
    async (e) => {
      await runSegment(e, { work: dirty(e) });
      await runSegment(e, { work: () => rmSync(e.repo, { recursive: true, force: true }) });
    },
    changed(1),
  ],
  [
    'resume without a worktree keeps the earlier change',
    async (e) => {
      await runSegment(e, { work: dirty(e) });
      await db.agentSession.update({ where: { id: e.sessionId }, data: { worktreePath: null } });
      await runSegment(e);
    },
    changed(1),
  ],
  [
    'resume without a worktree after a zero is unknown',
    async (e) => {
      await runSegment(e);
      await db.agentSession.update({ where: { id: e.sessionId }, data: { worktreePath: null } });
      await runSegment(e);
    },
    unknown,
  ],
  [
    'reads failing through every retry at the start never yield unchanged',
    async (e) => {
      let reads = 0;
      const findUnique = (args: never) =>
        (reads += 1) <= 3
          ? Promise.reject(new Error('db down'))
          : db.agentExecution.findUnique(args);
      await runSegment(e, { prisma: intercept({ findUnique }) });
    },
    unknown,
  ],
  [
    'every compare-update losing leaves the run unharmed and unknown',
    (e) => runSegment(e, { prisma: intercept({ updateMany: async () => ({ count: 0 }) }) }),
    unknown,
  ],
];

describe('code change record on real SQLite and git', () => {
  test.each(scenarios)(
    '%s',
    async (_label, scenario, expected) => {
      const execution = await seed();
      await scenario(execution);
      expect(await read(execution)).toEqual(expected as never);
    },
    60_000,
  );

  test('an execution without a worktree is unknown', async () => {
    const execution = await seed({ worktree: false });
    await runSegment(execution);
    expect(await read(execution)).toEqual(unknown as never);
  }, 60_000);

  test('a write landing between read and update is retried and both contents survive', async () => {
    const execution = await seed();
    const other = { type: 'file', name: 'other' };
    let injected = false;
    const updateMany = async (args: never) => {
      if (!injected) {
        injected = true;
        await db.agentExecution.update({
          where: { id: execution.id },
          data: { artifacts: JSON.stringify([other]) },
        });
      }
      return db.agentExecution.updateMany(args);
    };
    await runSegment(execution, { save: false, prisma: intercept({ updateMany }) });
    const row = await db.agentExecution.findUniqueOrThrow({ where: { id: execution.id } });
    expect(JSON.parse(row.artifacts!)).toEqual([
      other,
      expect.objectContaining({ type: 'code_change', open: false, changedFileCount: 0 }),
    ]);
  }, 60_000);

  test.each(['{broken', '{"type":"code_change"}'])(
    'a non-array artifacts value %s is left untouched and reads unknown',
    async (artifacts) => {
      const execution = await seed();
      await db.agentExecution.update({ where: { id: execution.id }, data: { artifacts } });
      await runSegment(execution, { save: false, work: dirty(execution) });
      const row = await db.agentExecution.findUniqueOrThrow({ where: { id: execution.id } });
      expect(row.artifacts).toBe(artifacts);
      expect(readCodeChange(row)).toEqual({ kind: 'unknown' });
    },
    60_000,
  );

  test.each([
    [['a.ts'], changed(1)],
    [[], unknown],
  ])('a still-open record with files %j', (changedFiles, expected) => {
    const record = { type: 'code_change', version: 1, changedFiles, incomplete: false, open: true };
    const artifacts = JSON.stringify([{ ...record, logSequence: -1, executionTimeMs: null }]);
    expect(readCodeChange({ artifacts, executionTimeMs: null })).toEqual(expected as never);
  });

  test.each([null, '[]', '[{"type":"code_change","version":1}]'])(
    'a row whose artifacts is %s reads unknown',
    (artifacts) => {
      expect(readCodeChange({ artifacts, executionTimeMs: null })).toEqual({ kind: 'unknown' });
    },
  );
});
