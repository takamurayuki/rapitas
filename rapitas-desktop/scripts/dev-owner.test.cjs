/**
 * dev-owner tests
 *
 * Task 1575: dev.js hands its identity to the servers it starts (every
 * backend start, including the exit-75 restart), its kills are identity
 * verified under a time budget, and the frontend wrapper stops `next dev`
 * when dev.js is gone. No real process is killed: tables, kills and clocks
 * are injected.
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const devOwner = require('./dev-owner.cjs');

// Handle-fallback audits must not land in rapitas-desktop/.data during tests.
process.env.RAPITAS_KILL_AUDIT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-owner-audit-'));
const vk = require('../../scripts/process-kill/verified-kill.cjs');
const source = (file) => fs.readFileSync(path.join(__dirname, file), 'utf8');
const WRAPPER_SCRIPT = '../../rapitas-frontend/scripts/dev-with-cache-check.js';

const T0 = Date.parse('2026-11-27T20:00:00Z');
const at = (ms) => vk.msToTicks(ms);
const row = (pid, ppid, bornMs, exe = 'bun.exe') => ({
  pid,
  ppid,
  birth: at(bornMs),
  exe,
  cmd: exe,
});

function deps(rows, opts = {}) {
  const executed = [];
  let clock = opts.start ?? T0 + 60_000;
  return {
    executed,
    deps: {
      readTableSync: () => ({ rows, portOwners: [], portOwnersKnown: true }),
      executeSync: (targets) => {
        executed.push(...targets.map((t) => t.pid));
        clock += opts.killCostMs ?? 0;
        return targets.map((t) => ({ pid: t.pid, result: 'killed' }));
      },
      audit: () => null,
      warn: () => {},
      now: () => clock,
    },
  };
}

test('the backend start passes the owner token, so the exit-75 restart inherits it', () => {
  const src = source('dev.js');
  const [, start] = source('dev-stack/backend/start.cjs').split('function startBackend(');
  assert.match(start, /env: devOwner\.buildOwnedEnv\([\s\S]*ownerToken\(\),\s*\)/);
  assert.match(start, /devOwner\.recordSpawnIdentitySync\(state\.backend\)/);
  // restartBackendInner starts the backend through startBackend again.
  const restart = source('dev-stack/backend/restart.cjs').split('function restartBackendInner(')[1];
  assert.match(restart.slice(0, 6000), /startBackend\(/);
  // The frontend gets the same token.
  const front = src.slice(src.indexOf('function startFrontendProcess('));
  assert.match(
    front.slice(0, 4000),
    /env: devOwner\.buildOwnedEnv\(\s*\{[\s\S]*?\},\s*ownerToken\(\),?\s*\)/,
  );
  // The token is cached once per dev.js run: a restart hands over the same owner.
  assert.match(
    src,
    /if \(cachedOwnerToken === undefined\) cachedOwnerToken = devOwner\.resolveOwnerToken\(\);/,
  );
});

test('buildOwnedEnv carries the same token on every start and clears a stale one', () => {
  const token = vk.formatOwnerToken({ pid: 38140, birth: at(T0), exe: 'node.exe' });
  const first = devOwner.buildOwnedEnv({ PATH: 'x' }, token);
  const restart = devOwner.buildOwnedEnv({ PATH: 'x' }, token);
  assert.equal(first.RAPITAS_DEV_OWNER, token);
  assert.equal(restart.RAPITAS_DEV_OWNER, token);
  assert.equal(
    'RAPITAS_DEV_OWNER' in devOwner.buildOwnedEnv({ RAPITAS_DEV_OWNER: '1:2' }, null),
    false,
  );
});

test('resolveOwnerToken reads this process; an unreadable identity means no owner', () => {
  assert.equal(
    devOwner.resolveOwnerToken(() => ({ birth: '123', exe: 'node.exe' })),
    `${process.pid}:123:node.exe`,
  );
  // Without the exe the owner cannot be checked the way kills are: no token.
  const warnOnce = console.warn;
  console.warn = () => {};
  try {
    assert.equal(
      devOwner.resolveOwnerToken(() => ({ birth: '123' })),
      null,
    );
  } finally {
    console.warn = warnOnce;
  }
  const warn = console.warn;
  console.warn = () => {};
  try {
    assert.equal(
      devOwner.resolveOwnerToken(() => {
        throw new Error('timeout');
      }),
      null,
    );
  } finally {
    console.warn = warn;
  }
});

test('forceKillPid refuses a PID born after it was selected (reuse) and kills one born before', () => {
  const { deps: d, executed } = deps([row(10, 1, T0 + 5_000), row(11, 1, T0 - 5_000)]);
  assert.throws(() => forceKill(10, d), /refused: born-after-selection/);
  forceKill(11, d);
  assert.deepEqual(executed, [11]);
  function forceKill(pid, dd) {
    return devOwner.forceKillPid(pid, { source: 'test', selectedAt: T0, deps: dd });
  }
});

test('forceKillPid reports a gone PID like taskkill did ("not found")', () => {
  const { deps: d } = deps([]);
  assert.throws(() => devOwner.forceKillPid(5, { source: 'test', deps: d }), /not found/);
});

test('killRow uses the CIM row birth as the identity', () => {
  const { deps: d, executed } = deps([row(20, 1, T0)]);
  assert.throws(
    () =>
      devOwner.killRow(
        { ProcessId: 20, Name: 'bun.exe', Birth: at(T0 - 2_000) },
        { source: 't', deps: d },
      ),
    /birth-mismatch/,
  );
  devOwner.killRow({ ProcessId: 20, Name: 'bun.exe', Birth: at(T0) }, { source: 't', deps: d });
  assert.deepEqual(executed, [20]);
});

test('cleanup kills stop once the 4 s budget is spent', () => {
  const { deps: d, executed } = deps([row(30, 1, T0), row(31, 1, T0)], { killCostMs: 4_500 });
  const outcome = devOwner.withKillBudget(
    devOwner.CLEANUP_KILL_BUDGET_MS,
    () => {
      devOwner.forceKillPid(30, { source: 't', deps: d });
      assert.throws(() => devOwner.forceKillPid(31, { source: 't', deps: d }), /budget-exceeded/);
    },
    d.now,
  );
  assert.deepEqual(executed, [30]);
  assert.equal(outcome.exceeded, true);
});

test('PID files: only an exact birth plus exe is used; reused PIDs are refused', () => {
  const { deps: d, executed } = deps([row(40, 1, T0 + 1_000), row(41, 1, T0 + 3_600_000)]);
  assert.equal(devOwner.killPidFileProcess({ pid: 40 }, { source: 't', deps: d }), 'legacy');
  // A spawn time alone (the previous format) proves nothing any more.
  assert.equal(
    devOwner.killPidFileProcess(
      { pid: 40, spawnedAtMs: T0, startedAt: new Date(T0).toISOString() },
      { source: 't', deps: d },
    ),
    'legacy',
  );
  assert.equal(
    devOwner.killPidFileProcess(
      { pid: 41, birth: at(T0), exe: 'bun.exe' },
      { source: 't', deps: d },
    ),
    'refused',
  );
  assert.equal(
    devOwner.killPidFileProcess(
      { pid: 40, birth: at(T0 + 1_000), exe: 'bun.exe' },
      { source: 't', deps: d },
    ),
    'killed',
  );
  assert.deepEqual(executed, [40]);
});

test('R5: the 4 s cleanup budget counts the time spent between kills too', () => {
  let clock = T0;
  const executed = [];
  const d = {
    readTableSync: () => ({
      rows: [row(32, 1, T0 - 1_000)],
      portOwners: [],
      portOwnersKnown: true,
    }),
    executeSync: (targets) => {
      executed.push(...targets.map((t) => t.pid));
      return targets.map((t) => ({ pid: t.pid, result: 'killed' }));
    },
    audit: () => null,
    warn: () => {},
    now: () => clock,
  };
  const outcome = devOwner.withKillBudget(
    devOwner.CLEANUP_KILL_BUDGET_MS,
    () => {
      clock += 5_000; // a port scan or a CIM query outside any kill
      assert.throws(() => devOwner.forceKillPid(32, { source: 't', deps: d }), /budget-exceeded/);
      assert.throws(
        () =>
          devOwner.killRow(
            { ProcessId: 32, Name: 'bun.exe', Birth: at(T0 - 1_000) },
            { source: 't', deps: d },
          ),
        /budget-exceeded/,
      );
    },
    d.now,
  );
  assert.deepEqual(executed, []);
  assert.equal(outcome.exceeded, true);
});

test('killProcessTree falls back to the child handle without a spawn record', () => {
  const audits = [];
  const signals = [];
  const child = {
    pid: 50,
    killed: false,
    exitCode: null,
    signalCode: null,
    kill: (s) => signals.push(s),
  };
  const d = { ...deps([]).deps, audit: (e) => audits.push(e) };
  assert.equal(devOwner.killProcessTree(child, { source: 't', deps: d }), false);
  assert.deepEqual(signals, ['SIGKILL']);
  assert.deepEqual(
    audits[0].targets.map((t) => t.result),
    ['killed-by-handle', 'unresolved'],
  );
});

test('killProcessTree kills the recorded child and its newer descendants', () => {
  const child = { pid: 60, killed: false, exitCode: null, signalCode: null, kill: () => {} };
  devOwner.recordSpawnIdentitySync(child, () => row(60, 1, T0 + 100));
  const { deps: d, executed } = deps([
    row(60, 1, T0 + 100),
    row(61, 60, T0 + 200),
    row(62, 60, T0 - 999_999),
  ]);
  assert.equal(devOwner.killProcessTree(child, { source: 't', deps: d }), true);
  assert.deepEqual(executed.sort(), [60, 61]);
});

test('frontend wrapper: dev.js gone twice, it kills next dev by identity and exits', async () => {
  const { watchOwnerAndCleanup } = require(WRAPPER_SCRIPT);
  const reads = [null, null];
  const kills = [];
  const exits = [];
  const warn = console.warn;
  console.warn = () => {};
  try {
    const w = watchOwnerAndCleanup(
      { owner: { pid: 38140, birth: at(T0), exe: 'node.exe' } },
      {
        readIdentity: async () => reads.shift(),
        readTableSync: () => ({
          rows: [
            row(process.pid, 1, T0),
            row(70, process.pid, T0 + 10, 'node.exe'),
            row(71, 70, T0 + 20, 'node.exe'),
          ],
          portOwners: [],
          portOwnersKnown: true,
        }),
        killSync: (req) => kills.push(req),
        exit: (code) => exits.push(code),
        schedule: () => () => {},
      },
    );
    await w.tick();
    assert.deepEqual(exits, []);
    await w.tick();
  } finally {
    console.warn = warn;
  }
  assert.deepEqual(exits, [1]);
  assert.deepEqual(
    kills[0].targets.map((t) => t.pid),
    [70, 71],
  );
  assert.equal(kills[0].source, 'frontend:owner-exit');
});

test('frontend wrapper: a reused owner PID also stops it; no owner means no watch', async () => {
  const { watchOwnerAndCleanup } = require(WRAPPER_SCRIPT);
  // Reused: born 2 s after the owner (outside the 1 s tolerance), another exe.
  const other = { birth: at(T0 + 2_000), exe: 'notepad.exe' };
  const exits = [];
  const warn = console.warn;
  console.warn = () => {};
  try {
    const w = watchOwnerAndCleanup(
      { owner: { pid: 38140, birth: at(T0), exe: 'node.exe' } },
      {
        readIdentity: async () => other,
        readTableSync: () => ({ rows: [], portOwners: [], portOwnersKnown: true }),
        killSync: () => {},
        exit: (code) => exits.push(code),
        schedule: () => () => {},
      },
    );
    await w.tick();
    await w.tick();
  } finally {
    console.warn = warn;
  }
  assert.deepEqual(exits, [1]);
  const src = source(WRAPPER_SCRIPT);
  assert.match(src, /if \(owner\) watchOwnerAndCleanup\(\{ owner \}\);/);
});

test('frontend owner cleanup protects the 3001 listener and audits an unavailable lookup', async () => {
  const { watchOwnerAndCleanup } = require(WRAPPER_SCRIPT);
  const owner = { pid: 38140, birth: at(T0), exe: 'node.exe' };
  const rows = [
    row(process.pid, 1, T0),
    row(70, process.pid, T0 + 10, 'bun.exe'),
    row(71, process.pid, T0 + 20, 'node.exe'),
  ];
  const scenarios = [
    { portOwners: [70], portOwnersKnown: true },
    { portOwners: [], portOwnersKnown: false },
  ];
  for (const [index, ports] of scenarios.entries()) {
    const requests = [];
    const exits = [];
    const audits = [];
    const warnings = [];
    const w = watchOwnerAndCleanup(
      { owner },
      {
        readIdentity: async () => null,
        readTableSync: () => ({ rows, ...ports }),
        killSync: (request) => requests.push(request),
        auditUnavailable: (table) =>
          vk.verifiedKillSync(
            { targets: [], table, requirePortOwners: true, source: 'frontend:owner-exit' },
            { audit: (entry) => audits.push(entry), warn: (warning) => warnings.push(warning) },
          ),
        exit: (code) => exits.push(code),
        schedule: () => () => {},
      },
    );
    await w.tick();
    await w.tick();
    if (index === 0) {
      assert.deepEqual(exits, [1]);
      assert.deepEqual(
        requests.flatMap((request) => request.targets.map((t) => t.pid)),
        [71],
      );
      assert.equal(requests[0].requirePortOwners, true);
      assert.deepEqual(audits, []);
    } else {
      assert.deepEqual(exits, []);
      assert.deepEqual(requests, []);
      assert.equal(audits[0].targets[0].result, 'unresolved');
      assert.equal(audits[0].targets[0].why, 'port-owners-unavailable');
      assert.equal(warnings.length, 1);
    }
  }
});

// Plan cases (f) and (h): the restart path may stop the old backend only when
// its birth, executable and command-line marker all match.
function backendDeps(rows, portOwners) {
  const executed = [];
  const audits = [];
  const warns = [];
  return {
    executed,
    audits,
    warns,
    deps: {
      readTableSync: () => ({ rows, portOwners }),
      executeSync: (targets) => {
        executed.push(...targets.map((t) => t.pid));
        return targets.map((t) => ({ pid: t.pid, result: 'killed' }));
      },
      audit: (e) => audits.push(e),
      warn: (m) => warns.push(m),
      now: () => T0 + 60_000,
    },
  };
}
const oldBackend = {
  pid: 7100,
  ppid: 7050,
  birth: at(T0 + 200),
  exe: 'bun.exe',
  cmd: 'bun server-entry.ts C:\Projects\rapitas\rapitas-backend',
};

test('(f) restart: the old backend matching birth, exe and marker is killed', () => {
  const child = { pid: 7100, exitCode: null, signalCode: null, kill: () => true };
  const recorded = devOwner.recordSpawnIdentitySync(child, () => oldBackend);
  assert.deepEqual(recorded, { pid: 7100, birth: oldBackend.birth, exe: 'bun.exe' });
  const h = backendDeps([oldBackend], [7100]);
  const killed = devOwner.killProcessTree(child, {
    source: 'dev-restart-backend',
    backendPolicy: devOwner.ALLOW_OWN_BACKEND,
    deps: h.deps,
  });
  assert.equal(killed, true);
  assert.deepEqual(h.executed, [7100]);
  assert.equal(h.audits[0].backendPolicy, 'allow-verified-own-backend');
  assert.equal(h.audits[0].targets[0].result, 'killed');
});

test('(h) restart: a reused 3001 PID is refused and only the handle is used', () => {
  let handleKills = 0;
  const child = { pid: 7100, exitCode: null, signalCode: null, kill: () => (handleKills += 1) };
  devOwner.recordSpawnIdentitySync(child, () => oldBackend);
  const explorer = { pid: 7100, ppid: 1, birth: at(T0 + 9_000_000), exe: 'explorer.exe', cmd: '' };
  const h = backendDeps([explorer], [7100]);
  const killed = devOwner.killProcessTree(child, {
    source: 'dev-restart-backend',
    backendPolicy: devOwner.ALLOW_OWN_BACKEND,
    deps: h.deps,
  });
  assert.equal(killed, false);
  assert.deepEqual(h.executed, []);
  assert.equal(h.audits[0].targets[0].result, 'refused');
  assert.equal(h.audits[0].targets[0].why, 'birth-mismatch');
  assert.ok(h.warns.length >= 1);
  assert.equal(handleKills, 1);
});

test('(h) port freeing: a bun on 3001 without the rapitas marker is refused', () => {
  const other = { ...oldBackend, cmd: 'bun run C:\elsewhere\index.ts' };
  const h = backendDeps([other], [7100]);
  assert.throws(
    () =>
      devOwner.killRow(
        { ProcessId: 7100, Name: 'bun.exe', Birth: other.birth },
        { source: 'dev-port-free', backendPolicy: devOwner.ALLOW_OWN_BACKEND, deps: h.deps },
      ),
    /refused: not-own-backend/,
  );
  assert.deepEqual(h.executed, []);
});

test('without the allow policy dev.js never stops the 3001 listener', () => {
  const h = backendDeps([oldBackend], [7100]);
  assert.throws(
    () =>
      devOwner.killRow(
        { ProcessId: 7100, Name: 'bun.exe', Birth: oldBackend.birth },
        { source: 'dev:stray-playwright', deps: h.deps },
      ),
    /refused: protected-backend/,
  );
});

test('recordSpawnIdentitySync records nothing for an exited child or a failed read', () => {
  const exited = { pid: 7101, exitCode: 0, signalCode: null, kill: () => true };
  assert.equal(
    devOwner.recordSpawnIdentitySync(exited, () => oldBackend),
    null,
  );
  const child = { pid: 7102, exitCode: null, signalCode: null, kill: () => true };
  assert.equal(
    devOwner.recordSpawnIdentitySync(child, () => null),
    null,
  );
  assert.equal(
    devOwner.recordSpawnIdentitySync(child, () => {
      throw new Error('ps');
    }),
    null,
  );
});

test('PID files carry the exact identity read at spawn, nothing else', () => {
  const child = { pid: 7103, exitCode: null, signalCode: null, kill: () => true };
  devOwner.recordSpawnIdentitySync(child, () => ({ ...oldBackend, pid: 7103 }));
  assert.deepEqual(devOwner.identityFields(7103), { birth: oldBackend.birth, exe: 'bun.exe' });
  assert.deepEqual(devOwner.identityFields(7999), {});
  const src = source('dev.js');
  assert.doesNotMatch(src + source('dev-stack/pid-files.cjs'), /spawnedAtMs: Date\.now\(\)/);
  assert.match(src, /devOwner\.recordSpawnIdentitySync\(frontend\)/);
});

test('restart, cleanup and port freeing go through the allow-listed sources', () => {
  for (const [file, id] of [
    ...['port-kill', 'port-free', 'pid-files'].map((n) => [`dev-stack/${n}.cjs`, 'dev-port-free']),
    ...['stray-bun', 'stray-helpers'].map((n) => [`dev-stack/${n}.cjs`, 'dev-restart-backend']),
    ['dev.js', 'dev-cleanup'],
  ])
    assert.ok(source(file).includes(`own('${id}'`), `${file} has no own('${id}', ...) call`);
  const src = source('dev.js');
  // The modules cannot ask for it themselves: dev.js hands `own` to each.
  for (const f of ['StrayHelperKillers', 'PortKillers', 'PortFreer', 'PidFiles', 'StrayBunKillers'])
    assert.match(src, new RegExp(String.raw`create${f}\(\{\s*own\b`));
  assert.match(
    src,
    /const own = \(source, reason, extra\) => \(\{ source, backendPolicy: OWN_BACKEND/,
  );
  const stop = source('dev-stack/backend/stop.cjs');
  assert.match(stop, /killProcessTree\(state\.backend, 'dev-restart-backend', ownBackendPolicy\)/);
  assert.match(src, /ownBackendPolicy: OWN_BACKEND,/);
  assert.match(src, /killProcessTree\(backend, 'dev-cleanup', OWN_BACKEND\)/);
});
