/**
 * execution-session-index tests
 *
 * AgentExecution reads filtered through their session must return exactly
 * what the relation filter returns, but reach SQLite as a sessionId IN list
 * (the relation filter scanned the ~540 MB table on every auto-run tick).
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PrismaClient } from '../../generated/prisma-sqlite';
import { SQLITE_INIT_SQL } from '../../src/generated/sqlite-init-sql';
import {
  createExecutionSessionIndexExtension,
  MAX_SESSION_IDS,
  sessionFilterOf,
  withSessionIds,
} from './execution-session-index';

type Hook = ReturnType<typeof createExecutionSessionIndexExtension>['query']['agentExecution'];

function hookWith(ids: number[] | Error) {
  const resolved: unknown[] = [];
  const ext = createExecutionSessionIndexExtension(async (filter) => {
    resolved.push(filter);
    if (ids instanceof Error) throw ids;
    return ids;
  });
  const seen: unknown[] = [];
  const run = (operation: string, args: unknown, transaction?: unknown) =>
    (ext.query.agentExecution as Hook).$allOperations({
      operation,
      args,
      query: async (a) => {
        seen.push(a);
        return a;
      },
      __internalParams: transaction ? { transaction } : {},
    });
  return { run, seen, resolved };
}

describe('sessionFilterOf', () => {
  test('a top-level session filter (plain or is) is rewritable', () => {
    expect(sessionFilterOf({ session: { config: { taskId: 5 } } })).toEqual({
      config: { taskId: 5 },
    });
    expect(sessionFilterOf({ status: 'x', session: { is: { mode: 'm' } } })).toEqual({ mode: 'm' });
  });

  test('isNot, null, an explicit sessionId and no session stay unchanged', () => {
    expect(sessionFilterOf({ session: { isNot: { mode: 'm' } } })).toBeNull();
    expect(sessionFilterOf({ session: null })).toBeNull();
    expect(sessionFilterOf({ session: { mode: 'm' }, sessionId: 3 })).toBeNull();
    expect(sessionFilterOf({ status: 'running' })).toBeNull();
    expect(sessionFilterOf(undefined)).toBeNull();
  });

  test('withSessionIds keeps every other condition', () => {
    expect(
      withSessionIds({ status: 'running', session: { mode: 'm' }, command: { not: 'r' } }, [1, 2]),
    ).toEqual({ status: 'running', command: { not: 'r' }, sessionId: { in: [1, 2] } });
  });
});

describe('the extension hook', () => {
  test('a read with a session filter reaches the query as a sessionId list', async () => {
    const h = hookWith([7, 8]);
    await h.run('findFirst', { where: { status: 'running', session: { config: { taskId: 1 } } } });
    expect(h.seen).toEqual([{ where: { status: 'running', sessionId: { in: [7, 8] } } }]);
    expect(h.resolved).toEqual([{ config: { taskId: 1 } }]);
  });

  test('writes, transactions, failed resolves and too many sessions run unchanged', async () => {
    const args = { where: { session: { config: { taskId: 1 } } } };
    const write = hookWith([1]);
    await write.run('updateMany', args);
    expect(write.seen).toEqual([args]);
    expect(write.resolved).toEqual([]);

    const tx = hookWith([1]);
    await tx.run('findMany', args, { kind: 'itx' });
    expect(tx.seen).toEqual([args]);

    const failed = hookWith(new Error('db'));
    await failed.run('count', args);
    expect(failed.seen).toEqual([args]);

    const many = hookWith(Array.from({ length: MAX_SESSION_IDS + 1 }, (_, i) => i + 1));
    await many.run('findMany', args);
    expect(many.seen).toEqual([args]);
  });
});

describe('real SQLite: same rows as the relation filter', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rapitas-exec-session-index-'));
  const dbPath = join(dir, 'test.db');
  const init = new Database(dbPath);
  init.exec(SQLITE_INIT_SQL);
  init.close();
  const base = new PrismaClient({ datasources: { db: { url: `file:${dbPath}` } } });
  const sent: unknown[] = [];
  // Prisma runs query hooks in the order they were added, so the probe goes last to see what is sent.
  const indexed = base
    .$extends(
      createExecutionSessionIndexExtension(async (filter, take) =>
        (await base.agentSession.findMany({ where: filter, select: { id: true }, take })).map(
          (s) => s.id,
        ),
      ),
    )
    .$extends({
      query: {
        agentExecution: {
          async $allOperations({ args, query }) {
            sent.push((args as { where?: unknown }).where);
            return query(args);
          },
        },
      },
    });

  afterAll(async () => {
    await base.$disconnect();
    rmSync(dir, { recursive: true, force: true });
  });

  test('findMany, count and findFirst agree with the unrewritten read', async () => {
    const taskIds: number[] = [];
    for (const title of ['a', 'b']) {
      const task = await base.task.create({ data: { title } });
      taskIds.push(task.id);
      const config = await base.developerModeConfig.create({ data: { taskId: task.id } });
      for (const mode of ['workflow-implementer', 'workflow-verifier']) {
        const session = await base.agentSession.create({ data: { configId: config.id, mode } });
        for (const status of ['completed', 'running']) {
          await base.agentExecution.create({
            data: { sessionId: session.id, command: `${title}-${mode}-${status}`, status },
          });
        }
      }
    }
    const reads: Array<{ where: Record<string, unknown> }> = [
      { where: { session: { config: { taskId: taskIds[0] } } } },
      { where: { status: 'running', session: { mode: 'workflow-verifier' } } },
      { where: { command: { not: 'x' }, session: { config: { taskId: { in: taskIds } } } } },
      { where: { session: { config: { taskId: 999_999 } } } },
    ];
    for (const read of reads) {
      sent.length = 0;
      const expected = await base.agentExecution.findMany({ ...read, orderBy: { id: 'asc' } });
      const actual = await indexed.agentExecution.findMany({ ...read, orderBy: { id: 'asc' } });
      expect(actual).toEqual(expected);
      expect(await indexed.agentExecution.count(read)).toBe(expected.length);
      expect(sent.every((w) => !('session' in (w as object)) && 'sessionId' in (w as object))).toBe(
        true,
      );
    }
    const first = await indexed.agentExecution.findFirst({
      where: { session: { config: { taskId: taskIds[1] } } },
      orderBy: { id: 'desc' },
      select: { command: true },
    });
    expect(first?.command).toBe('b-workflow-verifier-running');
  });
});
