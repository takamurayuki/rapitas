/**
 * appendEvent tests
 *
 * A transient SQLite socket timeout (P1008) gets exactly one retry; everything
 * else, and the final failure, stays a single ERROR. Also drives the retry
 * through the two production callers that reported the lost writes.
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

// NOTE: must be set before any import that may spool, so a failing run never
// writes to the real ~/.rapitas spool file.
const previousDataDir = process.env.RAPITAS_DATA_DIR;
const dataDir = mkdtempSync(join(tmpdir(), 'timeline-append-'));
process.env.RAPITAS_DATA_DIR = dataDir;

type CreateArgs = { data: Record<string, unknown> };

const createCalls: CreateArgs[] = [];
/** Errors thrown by successive create calls; `undefined` means success. */
let failures: unknown[] = [];
let failWhen: ((args: CreateArgs) => unknown) | null = null;

const logs: Array<{ name: string; level: string; fields: Record<string, unknown> }> = [];
const fakeLogger = (name: string) =>
  Object.fromEntries(
    ['debug', 'info', 'warn', 'error'].map((level) => [
      level,
      (fields: Record<string, unknown>) => logs.push({ name, level, fields }),
    ]),
  );

mock.module('../../config/logger', () => ({
  createLogger: fakeLogger,
  logger: fakeLogger('root'),
  getBackendLogFilePath: () => join(dataDir, 'backend.log'),
}));

mock.module('../../config/database', () => ({
  ensureDatabaseConnection: async () => {},
  prisma: {
    timelineEvent: {
      create: async (args: CreateArgs) => {
        createCalls.push(args);
        const id = createCalls.length;
        const failure = failWhen ? failWhen(args) : failures.shift();
        if (failure !== undefined) throw failure;
        return { id };
      },
    },
  },
}));

mock.module('../supervision/acceptance-status-service', () => ({
  refreshAcceptanceSnapshot: async () => {},
}));
mock.module('../supervision/observation-gap-detector', () => ({
  detectAndRecordGap: async () => {},
}));

const { appendEvent } = await import('./timeline');
const { recordIntervention } = await import('../supervision/intervention-detector');
const { emitHeartbeat } = await import('../supervision/supervision-heartbeat-scheduler');
const { readSpool, spoolFilePath } = await import('../supervision/supervision-write-spool');

const prismaError = (code: string, message = code) => Object.assign(new Error(message), { code });
const timelineLogs = (level: string) =>
  logs.filter((l) => l.name === 'memory:timeline' && l.level === level);
const event = { eventType: 'supervision_intervention' as const, correlationId: 'task-1' };

/** Resolves to whatever `promise` rejected with; fails the test if it resolved. */
async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('expected a rejection');
}

beforeEach(() => {
  createCalls.length = 0;
  logs.length = 0;
  failures = [];
  failWhen = null;
  rmSync(join(dataDir, 'supervision'), { recursive: true, force: true });
});

afterAll(() => {
  if (previousDataDir === undefined) delete process.env.RAPITAS_DATA_DIR;
  else process.env.RAPITAS_DATA_DIR = previousDataDir;
  rmSync(dataDir, { recursive: true, force: true });
});

describe('appendEvent P1008 retry', () => {
  test('writes once when the first attempt succeeds', async () => {
    expect(await appendEvent(event)).toEqual({ id: 1 });
    expect(createCalls).toHaveLength(1);
    expect(timelineLogs('info')).toHaveLength(0);
    expect(timelineLogs('error')).toHaveLength(0);
  });

  test('returns the id when the retry succeeds after one P1008', async () => {
    failures = [prismaError('P1008')];
    expect(await appendEvent(event)).toEqual({ id: 2 });
    expect(createCalls).toHaveLength(2);
    expect(timelineLogs('error')).toHaveLength(0);
    expect(timelineLogs('info').map((l) => l.fields)).toEqual([
      { eventType: 'supervision_intervention', code: 'P1008' },
    ]);
  });

  test('retries with the same data when payload is omitted', async () => {
    failures = [prismaError('P1008')];
    await appendEvent(event);
    expect(createCalls).toHaveLength(2);
    expect(createCalls[0].data.payload).toBe('{}');
    expect(createCalls[1]).toEqual(createCalls[0]);
  });

  test('logs one ERROR and throws after two P1008 failures', async () => {
    const second = prismaError('P1008', 'second');
    failures = [prismaError('P1008', 'first'), second];
    expect(await rejectionOf(appendEvent(event))).toBe(second);
    expect(createCalls).toHaveLength(2);
    expect(timelineLogs('error').map((l) => l.fields.err)).toEqual([second]);
  });

  test('does not retry errors other than P1008', async () => {
    for (const failure of [prismaError('P2002'), new Error('no code')]) {
      createCalls.length = 0;
      logs.length = 0;
      failures = [failure];
      expect(await rejectionOf(appendEvent(event))).toBe(failure);
      expect(createCalls).toHaveLength(1);
      expect(timelineLogs('error')).toHaveLength(1);
    }
  });

  test('does not retry when the thrown value is null', async () => {
    failures = [null];
    expect(await rejectionOf(appendEvent(event))).toBeNull();
    expect(createCalls).toHaveLength(1);
    expect(timelineLogs('error')).toHaveLength(1);
  });

  test('throws the second error when the retry fails differently', async () => {
    const second = prismaError('P2002');
    failures = [prismaError('P1008'), second];
    expect(await rejectionOf(appendEvent(event))).toBe(second);
    expect(createCalls).toHaveLength(2);
    expect(timelineLogs('error').map((l) => l.fields.err)).toEqual([second]);
  });

  test('counts retries per call for concurrent appends', async () => {
    let failed = false;
    failWhen = (args) => {
      if (args.data.correlationId !== 'a' || failed) return undefined;
      failed = true;
      return prismaError('P1008');
    };
    const [a, b] = await Promise.all([
      appendEvent({ ...event, correlationId: 'a' }),
      appendEvent({ ...event, correlationId: 'b' }),
    ]);
    expect(a.id).toBeGreaterThan(0);
    expect(b.id).toBeGreaterThan(0);
    expect(createCalls.map((c) => c.data.correlationId).sort()).toEqual(['a', 'a', 'b']);
    expect(timelineLogs('error')).toHaveLength(0);
  });
});

describe('production callers', () => {
  const intervention = { taskId: 1, sourceKind: 'workflow_transition_user' as const, note: 'n' };

  test('recordIntervention persists after one P1008 without spooling', async () => {
    expect(spoolFilePath().startsWith(dataDir)).toBe(true);
    failures = [prismaError('P1008')];
    expect(await recordIntervention(intervention)).toBe(true);
    expect(createCalls).toHaveLength(2);
    expect(readSpool().records).toHaveLength(0);
  });

  test('spools the intervention when both attempts time out', async () => {
    failures = [prismaError('P1008'), prismaError('P1008')];
    expect(await recordIntervention(intervention)).toBe(false);
    expect(createCalls).toHaveLength(2);
    expect(readSpool().records).toHaveLength(1);
  });

  test('emitHeartbeat persists the sample after one P1008', async () => {
    failures = [prismaError('P1008')];
    expect(await emitHeartbeat(60_000)).toBe(true);
    expect(createCalls).toHaveLength(2);
    expect(createCalls[1].data.eventType).toBe('supervision_monitor_heartbeat');
  });
});
