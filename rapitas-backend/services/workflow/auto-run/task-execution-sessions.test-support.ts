/**
 * task-execution-sessions.test-support
 *
 * Test-only: a recording stand-in for the Prisma client (and its transaction
 * client) installed as config/database, so a test can call a production entry
 * point and inspect how it narrowed its AgentExecution reads. Not a test.
 *
 * NOTE: Import this before any module under test and load those with
 * `await import` — bun's mock.module must be installed first.
 */
import { expect, mock } from 'bun:test';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

/** One recorded Prisma call. */
export interface Call {
  client: 'db' | 'tx';
  model: string;
  method: string;
  args: Record<string, unknown>;
}

export const calls: Call[] = [];

type Handler = (args: Record<string, unknown>) => unknown;

/** Per-test behaviour: the sessions every task owns and `model.method` overrides. */
export const state: { sessionIds: number[]; handlers: Record<string, Handler> } = {
  sessionIds: [11, 12],
  handlers: {},
};

/** Forget recorded calls and restore the default behaviour. */
export function reset(handlers: Record<string, Handler> = {}, sessionIds = [11, 12]): void {
  calls.length = 0;
  state.sessionIds = sessionIds;
  state.handlers = handlers;
}

function defaultResult(model: string, method: string): unknown {
  if (model === 'developerModeConfig') {
    const config = { agentSessions: state.sessionIds.map((id) => ({ id })) };
    return method === 'findMany' ? [config] : config;
  }
  if (method === 'findMany' || method === 'groupBy') return [];
  if (method === 'count') return 0;
  if (method === 'updateMany' || method === 'deleteMany' || method === 'createMany')
    return { count: 1 };
  if (method === 'create' || method === 'update' || method === 'upsert') return { id: 1 };
  return null;
}

function modelOf(client: Call['client'], model: string): unknown {
  return new Proxy(
    {},
    {
      get: (_target, method) => {
        if (typeof method !== 'string' || method === 'then') return undefined;
        return async (args: Record<string, unknown> = {}) => {
          calls.push({ client, model, method, args });
          const handler = state.handlers[`${model}.${method}`];
          return handler ? handler(args) : defaultResult(model, method);
        };
      },
    },
  );
}

function clientOf(client: Call['client']): unknown {
  return new Proxy(
    {},
    {
      get: (_target, name) => {
        // A thenable client would be unwrapped by `await`.
        if (typeof name !== 'string' || name === 'then') return undefined;
        if (name === '$transaction') {
          return async (work: unknown) =>
            typeof work === 'function' ? work(clientOf('tx')) : Promise.all(work as unknown[]);
        }
        return modelOf(client, name);
      },
    },
  );
}

/** The client the code under test sees. */
export const db = clientOf('db') as never;

const logger = { info() {}, debug() {}, warn() {}, error() {}, fatal() {}, trace() {} };
mock.module('../../../config/logger', () => ({
  logger,
  createLogger: () => logger,
  getBackendLogFilePath: () => join(tmpdir(), 'rapitas-test-backend.log'),
}));
mock.module('../../../config/database', () => ({
  prisma: db,
  ensureDatabaseConnection: async () => {},
}));
const config = await import('../../../config');
mock.module('../../../config', () => ({ ...config, prisma: db }));

/**
 * The recorded AgentExecution reads.
 *
 * @param methods - Read methods to include / 対象のメソッド
 * @returns Calls in order / 呼び出し順
 */
export function executionReads(methods = ['findFirst', 'findMany', 'count']): Call[] {
  return calls.filter((c) => c.model === 'agentExecution' && methods.includes(c.method));
}

/**
 * Assert that at least one read happened and that each found the task through
 * its session ids, with no `session` relation filter left in the where clause.
 *
 * @param reads - Reads to check / 確認する読み取り
 * @param ids - Expected session ids / 期待するセッション番号
 */
export function expectBySession(reads: Call[], ids: number[] = [11, 12]): void {
  expect(reads.length).toBeGreaterThan(0);
  for (const read of reads) {
    const where = JSON.stringify(read.args.where);
    expect(where).toContain(`"sessionId":{"in":${JSON.stringify(ids)}}`);
    expect(where).not.toContain('"session":');
  }
}
