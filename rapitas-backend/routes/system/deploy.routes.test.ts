/**
 * deploy.routes.test
 *
 * The HTTP shape. Two properties matter: a refusal must not come back as a
 * success (anything that reads only the status code would deploy-and-forget
 * on a request that did nothing), and GET must not act — it is the endpoint
 * you ask in order to decide whether to press POST, so it cannot restart
 * anything.
 *
 * Nothing is mocked. The router takes its collaborators as arguments for this
 * reason: `mock.module` on the scheduler replaces it for every other test
 * file in the run, and measured here it took `index.test.ts` from 45 passing
 * to 58 failing.
 */
import { describe, expect, test, beforeEach } from 'bun:test';
import { Elysia } from 'elysia';
import { createDeployRoutes } from './deploy.routes';
import type {
  DeployInspection,
  DeployNowResult,
} from '../../services/scheduling/auto-restart-merged-code/deploy-now';
import type { ActiveExecutionSnapshot } from '../../services/agents/resumable-execution/current-active-task-ids';
import type { RestartOnlyResult } from '../../services/scheduling/auto-restart-merged-code/restart-only';

let inspected = 0;
let deploys = 0;
let result: DeployNowResult = { deployed: true, reason: 'deployed', aheadCount: 2 };
let inspection: DeployInspection = { ready: true, reason: 'deployed', aheadCount: 2 };
let seenCommit: string | null | undefined;
const snapshot: ActiveExecutionSnapshot = {
  collectedAt: '2026-12-04T05:20:00.000Z',
  entries: [
    {
      id: 41,
      sources: [
        { source: 'worker', registeredAt: '2026-12-04T04:02:00.000Z' },
        { source: 'orchestrator', registeredAt: null },
      ],
    },
    {
      id: -1757,
      sources: [
        { source: 'runner', registeredAt: '2026-12-04T04:03:00.000Z' },
        { source: 'ledger', registeredAt: '2026-12-04T04:04:00.000Z' },
      ],
    },
  ],
};
let diagnose: () => Promise<ActiveExecutionSnapshot> = async () => snapshot;
let restarts = 0;
let restartResult: RestartOnlyResult = { restarting: true, reason: 'restarting' };

const app = new Elysia().use(
  createDeployRoutes({
    startupCommit: () => 'cafe123',
    deploy: async (commit) => {
      deploys += 1;
      seenCommit = commit;
      return result;
    },
    inspect: async (commit) => {
      inspected += 1;
      seenCommit = commit;
      return inspection;
    },
    diagnose: () => diagnose(),
    restart: async () => {
      restarts += 1;
      return restartResult;
    },
  }),
);

const call = (path: string, method: string) =>
  app.handle(new Request(`http://localhost${path}`, { method }));

beforeEach(() => {
  inspected = 0;
  deploys = 0;
  seenCommit = undefined;
  result = { deployed: true, reason: 'deployed', aheadCount: 2 };
  inspection = { ready: true, reason: 'deployed', aheadCount: 2 };
  diagnose = async () => snapshot;
  restarts = 0;
  restartResult = { restarting: true, reason: 'restarting' };
});

describe('POST /deploy/now', () => {
  test('reports what the deploy did', async () => {
    const res = await call('/deploy/now', 'POST');
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ deployed: true, aheadCount: 2 });
    expect(deploys).toBe(1);
  });

  // A refusal with a 200 is read as success by every caller that checks only
  // the status, which is most of them.
  test('answers 409 when a gate refused, with the gate named', async () => {
    result = { deployed: false, reason: 'running-executions', aheadCount: 2 };
    const res = await call('/deploy/now', 'POST');
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ deployed: false, reason: 'running-executions' });
  });

  test('passes the running process its own startup commit', async () => {
    await call('/deploy/now', 'POST');
    expect(seenCommit).toBe('cafe123');
  });
});

describe('GET /deploy/status', () => {
  test('reports whether it would go, and what is waiting', async () => {
    const res = await call('/deploy/status', 'GET');
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ready: true, aheadCount: 2 });
  });

  // This is the endpoint you ask BEFORE pressing the other one. If it could
  // restart the process, there would be nothing safe to ask.
  test('acts on nothing', async () => {
    inspection = { ready: false, reason: 'queue-not-empty', aheadCount: 4 };
    const res = await call('/deploy/status', 'GET');
    expect(res.status).toBe(200);
    expect(deploys).toBe(0);
    expect(inspected).toBe(1);
  });

  test('names each counted id with its sources and registration times while not ready', async () => {
    inspection = { ready: false, reason: 'running-executions', aheadCount: 17 };
    const res = await call('/deploy/status', 'GET');
    expect(await res.json()).toEqual({
      ready: false,
      reason: 'running-executions',
      aheadCount: 17,
      activeExecutionDiagnostics: { available: true, ...snapshot },
    });
    expect(deploys).toBe(0);
  });

  test('reports zero counted ids as available with an empty list', async () => {
    diagnose = async () => ({ collectedAt: snapshot.collectedAt, entries: [] });
    const res = await call('/deploy/status', 'GET');
    expect(await res.json()).toMatchObject({
      activeExecutionDiagnostics: { available: true, entries: [] },
    });
  });

  // A broken diagnostic must not take ready/reason with it, and must not read
  // as "nothing is counted".
  test('keeps the verdict and marks the diagnostics unavailable when collecting fails', async () => {
    diagnose = async () => {
      throw new Error('Worker not ready');
    };
    const res = await call('/deploy/status', 'GET');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ready: true,
      reason: 'deployed',
      aheadCount: 2,
      activeExecutionDiagnostics: { available: false },
    });
  });

  test('does not collect diagnostics on POST /deploy/now', async () => {
    let collected = 0;
    diagnose = async () => {
      collected += 1;
      return snapshot;
    };
    const res = await call('/deploy/now', 'POST');
    expect(await res.json()).not.toHaveProperty('activeExecutionDiagnostics');
    expect(collected).toBe(0);
  });
});

describe('POST /deploy/restart', () => {
  test('restarts without going through the deploy or its inspection', async () => {
    const res = await call('/deploy/restart', 'POST');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ restarting: true, reason: 'restarting' });
    expect(restarts).toBe(1);
    expect(deploys).toBe(0);
    expect(inspected).toBe(0);
  });

  test('answers a repeat while going down as 200, not as a refusal', async () => {
    restartResult = { restarting: true, reason: 'already-restarting' };
    const res = await call('/deploy/restart', 'POST');
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ restarting: true, reason: 'already-restarting' });
  });

  test('answers 409 when it refused, with the reason named', async () => {
    restartResult = { restarting: false, reason: 'no-restart-supervisor' };
    const res = await call('/deploy/restart', 'POST');
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ restarting: false, reason: 'no-restart-supervisor' });
  });

  // Another path (e.g. /shutdown, exit 0) reserved the shutdown first.
  test('answers 409 shutting-down when another shutdown is on its way', async () => {
    restartResult = { restarting: false, reason: 'shutting-down' };
    const res = await call('/deploy/restart', 'POST');
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ restarting: false, reason: 'shutting-down' });
  });

  // e.g. the skip-pull marker could not be written: nothing was scheduled, and
  // the phone must see a failure it can retry, not a restart.
  test('answers 500 when the restart could not be scheduled', async () => {
    const failing = new Elysia().use(
      createDeployRoutes({
        startupCommit: () => 'cafe123',
        deploy: async () => result,
        inspect: async () => inspection,
        diagnose: () => diagnose(),
        restart: async () => {
          throw new Error('EACCES: marker not writable');
        },
      }),
    );
    const res = await failing.handle(
      new Request('http://localhost/deploy/restart', { method: 'POST' }),
    );
    expect(res.status).toBe(500);
  });

  test('is not reachable with GET', async () => {
    const res = await call('/deploy/restart', 'GET');
    expect(res.status).toBe(404);
    expect(restarts).toBe(0);
  });
});

// The default export is what the route barrel mounts; if it did not build,
// the endpoints would not exist no matter how well the factory behaves.
describe('the mounted router', () => {
  test('is built with the real collaborators', async () => {
    const mounted = (await import('./deploy.routes')).default;
    expect(mounted).toBeDefined();
    const res = await new Elysia()
      .use(mounted)
      .handle(new Request('http://localhost/deploy/status'));
    // Outside the dev orchestrator there is no startup commit, which is the
    // guard working rather than a failure.
    // The worker is never started under test, so the real collector must be
    // wired in and report itself unavailable rather than an empty list.
    expect(await res.json()).toMatchObject({
      ready: false,
      reason: 'no-startup-commit',
      activeExecutionDiagnostics: { available: false },
    });
  });

  // Nothing relaunches a test process, so the real restart must refuse rather
  // than exit the test runner.
  test('wires the real restart, which refuses without a restart supervisor', async () => {
    const saved = {
      tauri: process.env.TAURI_BUILD,
      supervised: process.env.RAPITAS_RESTART_SUPERVISED,
    };
    delete process.env.TAURI_BUILD;
    delete process.env.RAPITAS_RESTART_SUPERVISED;
    try {
      const mounted = (await import('./deploy.routes')).default;
      const res = await new Elysia()
        .use(mounted)
        .handle(new Request('http://localhost/deploy/restart', { method: 'POST' }));
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ restarting: false, reason: 'no-restart-supervisor' });
    } finally {
      if (saved.tauri !== undefined) process.env.TAURI_BUILD = saved.tauri;
      if (saved.supervised !== undefined) process.env.RAPITAS_RESTART_SUPERVISED = saved.supervised;
    }
  });
});
