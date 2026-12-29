/**
 * database.request-timing.test
 *
 * The exported client carries the request timing hook, ahead of the workspace
 * extension. The client constructor is a fake; no database is opened.
 */
import { describe, expect, it, mock } from 'bun:test';

interface Registered {
  name: string;
  query: {
    $allOperations?: (call: {
      args: unknown;
      query: (args: unknown) => Promise<unknown>;
    }) => Promise<unknown>;
  };
}

const registered: Registered[] = [];
const warn = mock((_entry: Record<string, unknown>, _message: string) => {});
const logger = { info: () => {}, warn, error: () => {}, debug: () => {} };

mock.module('./logger', () => ({
  createLogger: () => logger,
  logger,
  getBackendLogFilePath: () => '',
}));
mock.module('./prisma-client-resolver', () => ({
  isSqlite: false,
  dbProvider: 'PostgreSQL',
  resolvePrismaClientCtor: () =>
    class FakePrismaClient {
      $connect() {
        return Promise.resolve();
      }
      $extends(extension: Registered): FakePrismaClient {
        registered.push(extension);
        return this;
      }
    },
}));

await import('./database');
const { timeRequest } = await import('../middleware/request-timing');

describe('request timing on the shared client', () => {
  it('database client registers the request timing query hook', async () => {
    // First registered is the outermost hook, so calls the workspace extension
    // re-issues on the base client are still counted.
    expect(registered.map((extension) => extension.name)).toEqual([
      'request-timing',
      'workspace-scope',
      'child-workspace',
      'execution-session-index',
    ]);

    const hook = registered[0].query.$allOperations!;
    let at = 0;
    const seen: unknown[] = [];
    let result: unknown;
    await timeRequest(
      new Request('http://localhost/tasks/1'),
      async () => {
        result = await hook({
          args: { where: { id: 1 } },
          query: async (args) => {
            seen.push(args);
            at += 1200;
            return 'row';
          },
        });
        return new Response('ok');
      },
      { now: () => at, readLag: () => ({ waitMs: 0, loopLagLast10sMs: 0 }) },
    );

    expect(result).toBe('row');
    expect(seen).toEqual([{ where: { id: 1 } }]);
    expect(warn.mock.calls[0][0]).toMatchObject({ dbMs: 1200, dbQueries: 1 });
  });
});
