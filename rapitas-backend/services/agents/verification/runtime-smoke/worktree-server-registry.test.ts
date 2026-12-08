import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isPriorRuntimeBoot, isRuntimeBootId } from './runtime-boot-identity';
const priorBoot = isPriorRuntimeBoot;
let observedBoot: string | undefined = 'linux:00000000-0000-0000-0000-000000000001';
mock.module('./runtime-boot-identity', () => ({
  readRuntimeBootId: async () => observedBoot,
  isPriorRuntimeBoot: priorBoot,
  isRuntimeBootId,
}));

let rows: any[] = [];
let storeFailed = false;
let removalFailed = false;
let spawnCount = 0;
let birth = '100';
let ready: () => Promise<boolean> = async () => true;
let stopCount = 0;
let stopTargets: Array<{ spawnedBefore: number; ids: Array<{ birth?: string }> }> = [];
let stopped = true;
let listenerOccupied = true;
let rootPresent = true;
let snapshotFailed = false;
let allocate: () => Promise<number> = async () => 45678;
let healthUrl: string | undefined;
let extraProcesses: Array<{
  pid: number;
  parentPid: number;
  birth: string;
  exe?: string;
  command: string;
}> = [];
const originalFetch = globalThis.fetch;
const temporaryWorkdirs: string[] = [];
let testWorkdir: string;
mock.module('./runtime-process-stop', () => ({
  auditRuntimeIdentityMismatch: () => {},
  terminateRuntimeIdentities: async () => {},
  stopRuntimeProcesses: async (identities: unknown[]) => {
    stopCount++;
    stopTargets.push({ spawnedBefore: spawnCount, ids: identities as Array<{ birth?: string }> });
    if (stopped) listenerOccupied = false;
    return { stopped, identities, reason: stopped ? undefined : 'exit-not-confirmed' };
  },
}));
mock.module('./runtime-registry-store', () => ({
  RuntimeRegistryStore: class {
    async read() {
      if (storeFailed) throw new Error('corrupt snapshot');
      return rows;
    }
    async update(change: (rows: any[]) => any[]) {
      if (storeFailed) throw new Error('disk failure');
      const next = change(rows);
      if (removalFailed && next.length < rows.length) throw new Error('removal failed');
      rows = next;
    }
  },
}));
mock.module('./runtime-process-snapshot', () => ({
  ownsRuntimePort: () => listenerOccupied,
  readRuntimeProcessSnapshot: async () => {
    if (snapshotFailed) throw new Error('snapshot timeout');
    return {
      processes: [
        ...(rootPresent
          ? [{ pid: 123, parentPid: 1, birth, exe: 'node.exe', command: 'owned' }]
          : []),
        ...extraProcesses,
      ],
      protectedPids: new Set(),
      listeners: listenerOccupied ? [{ port: 45678, pid: 123 }] : [],
    };
  },
}));
mock.module('./runtime-config', () => ({
  substitutePort: (s: string, p: number) => s.replaceAll('{port}', String(p)),
}));
mock.module('./app-launcher', () => ({
  allocateFreePort: () => allocate(),
  launchApp: () => {
    spawnCount++;
    return { pid: 123, logs: () => [], hasExited: () => false, exitCode: () => null };
  },
  waitForHealthy: (url: string) => {
    healthUrl = url;
    return ready();
  },
}));
const {
  acquireRuntimeServer,
  releaseRuntimeServer,
  recoverRuntimeServerRegistry,
  normalizeWorkdirKey,
  _resetForTests,
  _debugSnapshotForTests,
} = await import('./worktree-server-registry');
const cfg = {
  start: 'server {port}',
  url: 'http://127.0.0.1:{port}',
  healthPath: '/',
  readyTimeoutMs: 100,
  checkPaths: ['/'],
};
const { registry } = await import('./runtime-server-registry-types');
const { stopOwnedAndVerify, startupTracking } = await import('./runtime-server-registry-lifecycle');
// The timer-driven cases below were written against the former 2.5 s period.
startupTracking.intervalMs = 2_500;

async function quarantineAfterUnconfirmedStop() {
  const acquired = await acquireRuntimeServer(testWorkdir, cfg);
  if (!acquired.ok) throw new Error('Initial acquisition failed');
  releaseRuntimeServer(acquired.lease);
  const entry = registry.get(normalizeWorkdirKey(testWorkdir)!)!;
  stopped = false;
  await stopOwnedAndVerify(entry, 'test-timeout');
  expect(entry.state).toBe('quarantined');
}

test('missing npm script releases the reservation without spawning and permits a corrected retry', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'runtime-preflight-'));
  temporaryWorkdirs.push(dir);
  await mkdir(join(dir, 'rapitas-frontend'));
  const manifest = join(dir, 'rapitas-frontend', 'package.json');
  await writeFile(manifest, JSON.stringify({ scripts: {} }));
  const config = { ...cfg, start: 'cd rapitas-frontend && npm run dev:runtime -- -p {port}' };
  const rejected = await acquireRuntimeServer(dir, config);
  expect(rejected.ok).toBe(false);
  expect(JSON.stringify(rejected)).toContain('missing script');
  expect(spawnCount).toBe(0);
  expect(rows).toHaveLength(0);
  expect(_debugSnapshotForTests()).toHaveLength(0);
  await writeFile(manifest, JSON.stringify({ scripts: { 'dev:runtime': 'next dev' } }));
  expect((await acquireRuntimeServer(dir, config)).ok).toBe(true);
  expect(spawnCount).toBe(1);
});

test('fresh exit proof clears a transient quarantine and concurrent borrowers share one new server', async () => {
  await quarantineAfterUnconfirmedStop();
  rootPresent = false;
  listenerOccupied = false;
  allocate = async () => {
    rootPresent = true;
    listenerOccupied = true;
    return 45678;
  };
  const results = await Promise.all([
    acquireRuntimeServer(testWorkdir, cfg),
    acquireRuntimeServer(testWorkdir, cfg),
  ]);
  expect(results.every((result) => result.ok)).toBe(true);
  expect(spawnCount).toBe(2);
  expect(stopCount).toBe(1);
  expect(_debugSnapshotForTests()[0].leases).toBe(2);
});

test.each(['alive', 'port', 'reused', 'persistence', 'snapshot'])(
  'quarantine recovery stays closed with %s evidence',
  async (condition) => {
    await quarantineAfterUnconfirmedStop();
    if (condition === 'port') rootPresent = false;
    if (condition === 'reused') birth = '200';
    if (condition === 'snapshot') snapshotFailed = true;
    if (condition === 'persistence') {
      rootPresent = false;
      listenerOccupied = false;
      storeFailed = true;
    }
    const refused = await acquireRuntimeServer(testWorkdir, cfg);
    expect(refused.ok).toBe(false);
    // Task 1539: a quarantined worktree is an environment cause, machine-readable.
    expect(refused).toMatchObject({ unverifiable: true, cause: 'quarantined' });
    expect(_debugSnapshotForTests()[0].state).toBe('quarantined');
    expect(spawnCount).toBe(1);
    expect(stopCount).toBe(1);
  },
);
beforeEach(async () => {
  testWorkdir = await mkdtemp(join(tmpdir(), 'runtime-registry-case-'));
  temporaryWorkdirs.push(testWorkdir);
  observedBoot = 'linux:00000000-0000-0000-0000-000000000001';
  removalFailed = false;
  _resetForTests();
  rows = [];
  storeFailed = false;
  spawnCount = 0;
  birth = '100';
  ready = async () => true;
  stopCount = 0;
  stopTargets = [];
  stopped = true;
  listenerOccupied = true;
  extraProcesses = [];
  rootPresent = true;
  snapshotFailed = false;
  allocate = async () => 45678;
  healthUrl = undefined;
  globalThis.fetch = (async () => new Response('ok')) as typeof fetch;
});
afterEach(async () => {
  _resetForTests();
  globalThis.fetch = originalFetch;
  for (const dir of temporaryWorkdirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

test('different workdirs acquire independently on distinct ports and retain separate leases', async () => {
  const aDir = await mkdtemp(join(tmpdir(), 'runtime-workdir-a-'));
  const bDir = await mkdtemp(join(tmpdir(), 'runtime-workdir-b-'));
  temporaryWorkdirs.push(aDir, bDir);
  let port = 45678;
  allocate = async () => port++;
  const [a, b] = await Promise.all([
    acquireRuntimeServer(aDir, cfg),
    acquireRuntimeServer(bDir, cfg),
  ]);
  expect(a.ok && b.ok).toBe(true);
  if (!a.ok || !b.ok) throw new Error('acquisition failed');
  expect(a.port).not.toBe(b.port);
  expect(spawnCount).toBe(2);
  releaseRuntimeServer(a.lease);
  const bState = _debugSnapshotForTests().find((entry) => entry.key === normalizeWorkdirKey(bDir));
  expect(bState?.leases).toBe(1);
  expect(bState?.state).toBe('active');
  expect(stopCount).toBe(0);
});

function persistedServer() {
  return {
    key: normalizeWorkdirKey(testWorkdir),
    workdir: testWorkdir,
    state: 'active',
    configFingerprint: `${cfg.start}\u0000${cfg.url}\u0000${cfg.healthPath}`,
    port: 45678,
    baseUrl: 'http://127.0.0.1:45678',
    pid: 123,
    startedAt: new Date().toISOString(),
    identities: [{ pid: 123, parentPid: 1, birth: '100', exe: 'node.exe', command: 'owned' }],
  };
}

test('restart reuses a proven healthy server and persists discovered children', async () => {
  rows = [persistedServer()];
  extraProcesses = [{ pid: 124, parentPid: 123, birth: '101', exe: 'node.exe', command: 'child' }];
  expect((await acquireRuntimeServer(testWorkdir, cfg)).ok).toBe(true);
  expect(spawnCount).toBe(0);
  expect(stopCount).toBe(0);
  expect(rows[0].identities.map((p: { pid: number }) => p.pid)).toEqual([123, 124]);
});

test('restart removes a record only after identified processes and port are absent', async () => {
  rows = [persistedServer()];
  rootPresent = false;
  listenerOccupied = false;
  await recoverRuntimeServerRegistry();
  expect(_debugSnapshotForTests()).toEqual([]);
  expect(rows).toEqual([]);
  expect(spawnCount).toBe(0);
});

test('restart preserves unknown ownership without spawning or stopping anything', async () => {
  rows = [{ ...persistedServer(), identities: undefined, state: 'starting' }];
  expect((await acquireRuntimeServer(testWorkdir, cfg)).ok).toBe(false);
  expect(_debugSnapshotForTests()[0].state).toBe('quarantined');
  expect(rows[0].state).toBe('quarantined');
  expect(spawnCount).toBe(0);
  expect(stopCount).toBe(0);
});

test('a recent identity-less start stays blocked in the same OS boot until a different boot is observed', async () => {
  rows = [{ ...persistedServer(), identities: undefined, state: 'starting' }];
  rootPresent = false;
  listenerOccupied = false;
  await recoverRuntimeServerRegistry();
  expect(rows).toHaveLength(1);
  expect(rows[0].bootId).toBe('linux:00000000-0000-0000-0000-000000000001');
  _resetForTests();
  await recoverRuntimeServerRegistry();
  expect(rows).toHaveLength(1);
  _resetForTests();
  observedBoot = undefined;
  await recoverRuntimeServerRegistry();
  expect(rows).toHaveLength(1);
  _resetForTests();
  observedBoot = 'linux:00000000-0000-0000-0000-000000000002';
  try {
    await recoverRuntimeServerRegistry();
    expect(rows).toEqual([]);
    expect(spawnCount).toBe(0);
    expect(stopCount).toBe(0);
  } finally {
    observedBoot = 'linux:00000000-0000-0000-0000-000000000001';
  }
});

/** Task 970: 根の身元取得前に保存され、再起動ごとに隔離された起動予約。 */
function staleIdentityLessRecord(overrides: Record<string, unknown> = {}) {
  const { port: _port, baseUrl: _baseUrl, pid: _pid, ...base } = persistedServer();
  return {
    ...base,
    state: 'quarantined',
    identities: [],
    startedAt: new Date(Date.now() - 10 * 60_000).toISOString(),
    ...overrides,
  };
}

test('a stale identity-less record is released in the same OS boot once port and directory prove no survivor', async () => {
  rows = [staleIdentityLessRecord()];
  rootPresent = false;
  listenerOccupied = false;
  await recoverRuntimeServerRegistry();
  expect(rows).toEqual([]);
  expect(_debugSnapshotForTests()).toEqual([]);
  expect(stopCount).toBe(0);
  // The workdir is free, so a fresh spawn must be permitted; the launched
  // server then owns its identity and port again.
  allocate = async () => {
    rootPresent = true;
    listenerOccupied = true;
    return 45678;
  };
  expect((await acquireRuntimeServer(testWorkdir, cfg)).ok).toBe(true);
  expect(spawnCount).toBe(1);
});

test('a stale identity-less record stays quarantined while its directory lock names a live process', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'runtime-occupied-'));
  temporaryWorkdirs.push(dir);
  await mkdir(join(dir, 'rapitas-frontend', '.next', 'dev'), { recursive: true });
  await writeFile(
    join(dir, 'rapitas-frontend', '.next', 'dev', 'lock'),
    JSON.stringify({ pid: 123 }),
  );
  rows = [staleIdentityLessRecord({ key: normalizeWorkdirKey(dir), workdir: dir })];
  rootPresent = true;
  listenerOccupied = false;
  await recoverRuntimeServerRegistry();
  expect(rows).toHaveLength(1);
  expect((await acquireRuntimeServer(dir, cfg)).ok).toBe(false);
  expect(_debugSnapshotForTests()[0].state).toBe('quarantined');
  expect(spawnCount).toBe(0);
  expect(stopCount).toBe(0);
});

test('a stale identity-less record stays quarantined while its recorded port is still listening', async () => {
  rows = [staleIdentityLessRecord({ port: 45678 })];
  rootPresent = false;
  listenerOccupied = true;
  await recoverRuntimeServerRegistry();
  expect(rows).toHaveLength(1);
  expect((await acquireRuntimeServer(testWorkdir, cfg)).ok).toBe(false);
  expect(spawnCount).toBe(0);
});

test('a quarantined identity-less entry clears on a later acquire once its record has aged past the grace window', async () => {
  rows = [{ ...persistedServer(), identities: undefined, state: 'starting' }];
  rootPresent = false;
  listenerOccupied = false;
  await recoverRuntimeServerRegistry();
  const key = normalizeWorkdirKey(testWorkdir)!;
  expect(registry.get(key)?.state).toBe('quarantined');
  expect((await acquireRuntimeServer(testWorkdir, cfg)).ok).toBe(false);
  registry.get(key)!.recordedAt = Date.now() - 2 * 60_000;
  allocate = async () => {
    rootPresent = true;
    listenerOccupied = true;
    return 45678;
  };
  expect((await acquireRuntimeServer(testWorkdir, cfg)).ok).toBe(true);
  expect(spawnCount).toBe(1);
  expect(stopCount).toBe(0);
});

test('a changed OS boot does not release an occupied runtime port', async () => {
  rows = [{ ...persistedServer(), bootId: 'linux:00000000-0000-0000-0000-000000000003' }];
  listenerOccupied = true;
  await recoverRuntimeServerRegistry();
  expect(rows).toHaveLength(1);
  expect(stopCount).toBe(0);
});

test('reboot proof cannot bypass a failed durable removal', async () => {
  rows = [
    {
      ...persistedServer(),
      identities: undefined,
      bootId: 'linux:00000000-0000-0000-0000-000000000003',
    },
  ];
  rootPresent = false;
  listenerOccupied = false;
  removalFailed = true;
  await expect(recoverRuntimeServerRegistry()).rejects.toThrow('removal failed');
  expect((await acquireRuntimeServer(testWorkdir, cfg)).ok).toBe(false);
  expect(rows).toHaveLength(1);
  expect(spawnCount).toBe(0);
  expect(stopCount).toBe(0);
});

// NOTE: Was "restart preserves reused PID ownership" — the reused PID kept the
// workdir quarantined. A reused PID now proves the recorded server exited
// (task 1521, 2026-11-21); what must hold is that the new holder of the number
// is never a stop target (runtime-process-stop re-checks birth before any
// signal, covered in runtime-process-stop.test.ts).
test('restart forgets a server whose PID was reused, never targeting the new process', async () => {
  rows = [persistedServer()];
  birth = '200';
  await acquireRuntimeServer(testWorkdir, cfg);
  expect(rows.some((r) => r.state === 'quarantined')).toBe(false);
  // Only stops issued while clearing the old record count: in this fake world
  // a server spawned afterwards also appears as pid 123 / birth 200.
  for (const stop of stopTargets.filter((s) => s.spawnedBefore === 0)) {
    expect(stop.ids.some((t) => t.birth === '200')).toBe(false);
  }
});

test('concurrent consumers share one spawn and receive separate leases on its actual port', async () => {
  const [a, b] = await Promise.all([
    acquireRuntimeServer(testWorkdir, cfg),
    acquireRuntimeServer(testWorkdir, cfg),
  ]);
  expect(a.ok && b.ok).toBe(true);
  if (!a.ok || !b.ok) throw new Error('acquire failed');
  expect(a.port).toBe(b.port);
  expect(a.lease).not.toBe(b.lease);
  expect(spawnCount).toBe(1);
  releaseRuntimeServer(a.lease);
  releaseRuntimeServer(a.lease);
  expect(_debugSnapshotForTests()[0].leases).toBe(1);
});

test('localhost is normalized before the initial health check', async () => {
  const result = await acquireRuntimeServer(testWorkdir, {
    ...cfg,
    url: 'http://localhost:{port}',
  });
  expect(result.ok).toBe(true);
  expect(healthUrl).toBe('http://127.0.0.1:45678/');
});

test('他の借り手の占有待機がタイムアウトすると lock_held で返す', async () => {
  expect((await acquireRuntimeServer(testWorkdir, cfg)).ok).toBe(true);
  const result = await acquireRuntimeServer(
    testWorkdir,
    { ...cfg, start: 'different-server {port}' },
    { waitTimeoutMs: 0 },
  );
  expect(result).toMatchObject({ ok: false, unverifiable: true, cause: 'lock_held' });
  expect(spawnCount).toBe(1);
  expect(stopCount).toBe(0);
  expect(_debugSnapshotForTests()[0]).toMatchObject({ state: 'active', leases: 1 });
});

test('last cancellation during port allocation releases the reservation without spawning', async () => {
  let finish!: (port: number) => void;
  allocate = () =>
    new Promise((resolve) => {
      finish = resolve;
    });
  const controller = new AbortController();
  const pending = acquireRuntimeServer(testWorkdir, cfg, { signal: controller.signal });
  for (let i = 0; i < 100 && !finish; i++) await new Promise((r) => setTimeout(r, 1));
  expect(finish).toBeDefined();
  controller.abort();
  expect((await pending).ok).toBe(false);
  finish(45678);
  for (let i = 0; i < 100 && _debugSnapshotForTests().length; i++)
    await new Promise((r) => setTimeout(r, 1));
  expect(spawnCount).toBe(0);
  expect(stopCount).toBe(0);
  expect(rows).toEqual([]);
  expect(_debugSnapshotForTests()).toEqual([]);
  allocate = async () => 45678;
  expect((await acquireRuntimeServer(testWorkdir, cfg)).ok).toBe(true);
});

test('corrupt persisted state prevents any spawn', async () => {
  storeFailed = true;
  expect((await acquireRuntimeServer(testWorkdir, cfg)).ok).toBe(false);
  expect(spawnCount).toBe(0);
});

test('PID reuse during reacquisition holds the workdir without a replacement spawn', async () => {
  expect((await acquireRuntimeServer(testWorkdir, cfg)).ok).toBe(true);
  birth = '200';
  expect((await acquireRuntimeServer(testWorkdir, cfg)).ok).toBe(false);
  expect(_debugSnapshotForTests()[0].state).toBe('quarantined');
  expect(spawnCount).toBe(1);
});

test('one cancelled consumer does not cancel the other shared startup', async () => {
  let finish!: (healthy: boolean) => void;
  ready = () =>
    new Promise((resolve) => {
      finish = resolve;
    });
  const controller = new AbortController();
  const a = acquireRuntimeServer(testWorkdir, cfg, { signal: controller.signal });
  const b = acquireRuntimeServer(testWorkdir, cfg);
  for (let i = 0; i < 20 && !finish; i++) await new Promise((r) => setTimeout(r, 1));
  expect(finish).toBeDefined();
  controller.abort();
  expect((await a).ok).toBe(false);
  finish(true);
  expect((await b).ok).toBe(true);
  expect(spawnCount).toBe(1);
  expect(_debugSnapshotForTests()[0].leases).toBe(1);
});

test('last cancellation cleans up startup and never leaks a success lease', async () => {
  let finish!: (healthy: boolean) => void;
  ready = () =>
    new Promise((resolve) => {
      finish = resolve;
    });
  const controller = new AbortController();
  const result = acquireRuntimeServer(testWorkdir, cfg, { signal: controller.signal });
  for (let i = 0; i < 20 && !finish; i++) await new Promise((r) => setTimeout(r, 1));
  controller.abort();
  expect((await result).ok).toBe(false);
  finish(true);
  for (let i = 0; i < 20 && _debugSnapshotForTests().length; i++)
    await new Promise((r) => setTimeout(r, 1));
  expect(stopCount).toBe(1);
  expect(_debugSnapshotForTests()).toEqual([]);
});

test('startup timeout with unconfirmed termination blocks a replacement spawn', async () => {
  ready = async () => false;
  stopped = false;
  expect((await acquireRuntimeServer(testWorkdir, cfg)).ok).toBe(false);
  expect(_debugSnapshotForTests()[0].state).toBe('quarantined');
  expect((await acquireRuntimeServer(testWorkdir, cfg)).ok).toBe(false);
  expect(spawnCount).toBe(1);
});

test('active-record write failure triggers cleanup and keeps exclusion until durable removal', async () => {
  ready = async () => {
    storeFailed = true;
    return true;
  };
  expect((await acquireRuntimeServer(testWorkdir, cfg)).ok).toBe(false);
  expect(stopCount).toBe(1);
  expect(_debugSnapshotForTests()[0].state).toBe('quarantined');
  expect((await acquireRuntimeServer(testWorkdir, cfg)).ok).toBe(false);
  expect(spawnCount).toBe(1);
});

test('children born during health polling are recorded before startup finishes', async () => {
  let finish!: (healthy: boolean) => void;
  ready = () =>
    new Promise((resolve) => {
      finish = resolve;
    });
  const starting = acquireRuntimeServer(testWorkdir, cfg);
  for (let i = 0; i < 20 && !finish; i++) await new Promise((r) => setTimeout(r, 1));
  extraProcesses = [
    { pid: 124, parentPid: 123, birth: '101', exe: 'node.exe', command: 'late child' },
  ];
  await new Promise((r) => setTimeout(r, 2700));
  expect(rows[0].state).toBe('starting');
  expect(rows[0].identities.map((p: { pid: number }) => p.pid)).toEqual([123, 124]);
  finish(true);
  expect((await starting).ok).toBe(true);
});

// Task 520: 起動中に終了した子プロセスの PID 再利用で正常な起動を隔離しない。
test('a helper whose PID is reused during startup does not abort the launch', async () => {
  extraProcesses = [{ pid: 124, parentPid: 123, birth: '101', exe: 'node.exe', command: 'helper' }];
  ready = async () => {
    await new Promise((r) => setTimeout(r, 3200)); // first tracker tick adopts the helper
    extraProcesses = [
      { pid: 124, parentPid: 1, birth: '900', exe: 'node.exe', command: 'unrelated' },
    ];
    await new Promise((r) => setTimeout(r, 2800)); // second tick sees the reuse
    return true;
  };
  const result = await acquireRuntimeServer(testWorkdir, cfg);
  expect(result.ok).toBe(true);
  const owned = _debugSnapshotForTests()[0];
  expect(owned.state).not.toBe('quarantined');
}, 20_000);
