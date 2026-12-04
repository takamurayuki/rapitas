/**
 * test-child-env.test
 *
 * Every `bun test` child started by a gate or by the shuffle run must be cut off
 * from the session bus: a keyring read there spins forever once the process holds
 * descriptors above 1024 (task 1784). The spawn is faked, so no suite runs.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { GATES, TEST_CHILD_ENV, type TestSuiteGate } from './ci-gates';
import { runTestSuiteGate } from './run-gate';
import { runBatches } from './shuffle-test';

const KEY = 'DBUS_SESSION_BUS_ADDRESS';
const BLOCKED = 'unix:path=/nonexistent';
const suites = GATES.filter((gate): gate is TestSuiteGate => gate.kind === 'test-suite');

interface Call {
  command: string[];
  env: Record<string, string | undefined>;
}

/** A spawn that records each child and answers with the given exit codes in turn. */
function fakeSpawn(codes: number[]) {
  const calls: Call[] = [];
  const spawn = ((command: string[], options: { env: Call['env'] }) => {
    calls.push({ command, env: options.env });
    return { exited: Promise.resolve(codes[calls.length - 1] ?? 0), pid: 0 };
  }) as unknown as typeof Bun.spawn;
  return { calls, spawn };
}

let saved: string | undefined;
beforeAll(() => {
  saved = process.env[KEY];
  // A developer machine or a runner may already point at a real bus.
  process.env[KEY] = 'unix:path=/run/user/1000/bus';
});
afterAll(() => {
  if (saved === undefined) delete process.env[KEY];
  else process.env[KEY] = saved;
});

test('the shared value is an address nothing listens on', () => {
  expect(TEST_CHILD_ENV).toEqual({ [KEY]: BLOCKED });
});

describe('gate children', () => {
  test('the scan covers the three test-suite gates', () => {
    expect(suites.map((gate) => gate.id)).toEqual(
      expect.arrayContaining(['backend-tests', 'route-regression', 'sqlite-tests']),
    );
  });

  test.each(suites.map((gate) => [gate.id, gate] as const))(
    '%s overrides an inherited bus address',
    async (_id, gate) => {
      // Exit 1 keeps the backend gate away from its coverage floor check.
      const { calls, spawn } = fakeSpawn([1]);

      expect(await runTestSuiteGate(gate, null, { spawn })).toBe(1);

      expect(calls).toHaveLength(1);
      expect(calls[0]!.env[KEY]).toBe(BLOCKED);
    },
  );

  test('sqlite-tests keeps its own database settings', async () => {
    const { calls, spawn } = fakeSpawn([1]);

    await runTestSuiteGate(suites.find((gate) => gate.id === 'sqlite-tests')!, null, { spawn });

    expect(calls[0]!.env.RAPITAS_DB_PROVIDER).toBe('sqlite');
    expect(calls[0]!.env.DATABASE_URL).toBe('file:./rapitas-ci.db');
  });
});

describe('shuffle children', () => {
  test('every batch gets the value and an early failure is not lost', async () => {
    const { calls, spawn } = fakeSpawn([2, 0]);

    expect(await runBatches([['a.test.ts'], ['b.test.ts']], '.', spawn)).toBe(2);

    expect(calls.map((call) => call.command)).toEqual([
      ['bun', 'test', '--isolate', 'a.test.ts'],
      ['bun', 'test', '--isolate', 'b.test.ts'],
    ]);
    expect(calls.map((call) => call.env[KEY])).toEqual([BLOCKED, BLOCKED]);
    // The rest of the ambient environment still reaches the child.
    expect(calls[0]!.env.PATH ?? calls[0]!.env.Path).toBeDefined();
  });

  test('no batches means no child and success', async () => {
    const { calls, spawn } = fakeSpawn([]);

    expect(await runBatches([], '.', spawn)).toBe(0);
    expect(calls).toHaveLength(0);
  });
});
