/**
 * backend-policy tests
 *
 * Which kill paths may stop rapitas's own backend (plan cases (f), (h)-(k)):
 * only BACKEND_STOP_SOURCES with 'allow-verified-own-backend', and only when
 * the 3001 listener's birth, executable and command-line marker all match.
 * No real process is killed: the table, executor and audit are injected.
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const vk = require('./verified-kill.cjs');

const T0 = Date.parse('2026-11-28T09:00:00Z');
const at = (ms) => vk.msToTicks(ms);
const row = (pid, ppid, bornMs, exe, cmd = exe) => ({ pid, ppid, birth: at(bornMs), exe, cmd });

const BACKEND = row(
  3100,
  3050,
  T0 + 100,
  'bun.exe',
  'bun server-entry.ts --cwd C:\\x\\rapitas-backend',
);
const WRAPPER = row(3050, 3000, T0 + 50, 'bun.exe', 'bun run dev:stable');
const DEVJS = row(3000, 1, T0, 'node.exe', 'node scripts/dev.js');

function harness(rows, portOwners) {
  const calls = { executed: [], audits: [], warns: [] };
  const deps = {
    readTableSync: () => ({ rows, portOwners }),
    readTable: async () => ({ rows, portOwners }),
    executeSync: (targets) => {
      calls.executed.push(...targets.map((t) => t.pid));
      return targets.map((t) => ({ pid: t.pid, result: 'killed' }));
    },
    execute: async (targets) => deps.executeSync(targets),
    audit: (entry) => calls.audits.push(entry),
    warn: (msg, detail) => calls.warns.push({ msg, detail }),
    now: () => T0 + 60_000,
  };
  return { deps, calls };
}

test('the allow-list is exactly the four backend-stopping paths', () => {
  assert.deepEqual(
    [...vk.BACKEND_STOP_SOURCES],
    ['dev-restart-backend', 'dev-cleanup', 'dev-port-free', 'backend-port-free'],
  );
});

for (const source of vk.BACKEND_STOP_SOURCES) {
  test(`(f)(g) ${source} stops a verified own backend on 3001`, () => {
    const { deps, calls } = harness([DEVJS, WRAPPER, BACKEND], [3100]);
    const res = vk.verifiedKillSync(
      {
        targets: [{ pid: 3100, birth: BACKEND.birth, exe: 'bun.exe' }],
        source,
        backendPolicy: vk.ALLOW_OWN_BACKEND,
        selfPid: 3000,
      },
      deps,
    );
    assert.deepEqual(res.killed, [3100]);
    assert.deepEqual(calls.executed, [3100]);
    assert.equal(calls.audits[0].backendPolicy, 'allow-verified-own-backend');
    assert.equal(calls.audits[0].targets[0].result, 'killed');
  });
}

test('(h) a reused 3001 PID with another birth is refused on the restart path', () => {
  const reused = row(3100, 1, T0 + 9_000_000, 'explorer.exe');
  const { deps, calls } = harness([DEVJS, reused], [3100]);
  const res = vk.verifiedKillSync(
    {
      targets: [{ pid: 3100, birth: BACKEND.birth, exe: 'bun.exe' }],
      source: 'dev-restart-backend',
      backendPolicy: vk.ALLOW_OWN_BACKEND,
      selfPid: 3000,
    },
    deps,
  );
  assert.deepEqual(res.killed, []);
  assert.equal(calls.executed.length, 0);
  assert.equal(res.targets[0].result, 'refused');
  assert.equal(res.targets[0].why, 'birth-mismatch');
  assert.equal(calls.warns.length, 1);
});

test('(h) a 3001 listener that is not a rapitas backend is refused (exe, marker)', () => {
  const node = row(3100, 1, T0 + 100, 'node.exe', 'node other-app.js');
  const bun = row(3101, 1, T0 + 100, 'bun.exe', 'bun run some-other-project/index.ts');
  const { deps, calls } = harness([DEVJS, node, bun], [3100, 3101]);
  const res = vk.verifiedKillSync(
    {
      targets: [
        { pid: 3100, birth: node.birth },
        { pid: 3101, birth: bun.birth },
      ],
      source: 'backend-port-free',
      backendPolicy: vk.ALLOW_OWN_BACKEND,
      selfPid: 3000,
    },
    deps,
  );
  assert.deepEqual(
    res.targets.map((t) => [t.result, t.why]),
    [
      ['refused', 'exe-mismatch'],
      ['refused', 'not-own-backend'],
    ],
  );
  assert.equal(calls.executed.length, 0);
});

const PROTECTED_SOURCES = [
  'agent-core',
  'pid-file-cleanup',
  'process-tree',
  'verify-command-runner',
  'runtime-smoke',
  'playwright-worker',
  'phase-residue-sweep',
];

for (const source of PROTECTED_SOURCES) {
  test(`(i) ${source} never stops the backend, its ancestors or the 3001 listener`, () => {
    const { deps, calls } = harness([DEVJS, WRAPPER, BACKEND], [3100]);
    const res = vk.verifiedKillSync(
      {
        targets: [BACKEND, WRAPPER, DEVJS].map((r) => ({ pid: r.pid, birth: r.birth, exe: r.exe })),
        tree: true,
        source,
        selfPid: 42,
      },
      deps,
    );
    assert.deepEqual(res.killed, []);
    assert.equal(calls.executed.length, 0);
    assert.ok(res.targets.every((t) => t.result === 'refused' && t.why === 'protected-backend'));
    assert.equal(calls.audits[0].backendPolicy, 'protect');
  });
}

test('(j) an agent source asking for the allow policy is downgraded and audited', () => {
  const { deps, calls } = harness([DEVJS, WRAPPER, BACKEND], [3100]);
  const res = vk.verifiedKillSync(
    {
      targets: [{ pid: 3100, birth: BACKEND.birth, exe: 'bun.exe' }],
      source: 'agent-core',
      backendPolicy: vk.ALLOW_OWN_BACKEND,
      selfPid: 42,
    },
    deps,
  );
  assert.deepEqual(res.killed, []);
  assert.equal(res.targets[0].why, 'backend-policy-not-allowed');
  assert.equal(calls.audits[0].backendPolicy, 'protect');
  assert.equal(calls.audits[0].backendPolicyWhy, 'backend-policy-not-allowed');
  assert.ok(calls.warns.some((w) => w.msg.includes('backend-policy-not-allowed')));
});

test('(k) the allow policy still protects system names and the caller ancestry', () => {
  // explorer is not in the caller's ancestry here, so only its name protects it.
  const explorer = row(10, 1, T0, 'explorer.exe');
  const shell = row(20, 1, T0 + 1, 'powershell.exe');
  const devjs = row(30, 20, T0 + 2, 'node.exe', 'node dev.js');
  const { deps, calls } = harness([explorer, shell, devjs], []);
  const res = vk.verifiedKillSync(
    {
      targets: [explorer, shell].map((r) => ({ pid: r.pid, birth: r.birth })),
      source: 'dev-cleanup',
      backendPolicy: vk.ALLOW_OWN_BACKEND,
      selfPid: 30,
    },
    deps,
  );
  assert.deepEqual(
    res.targets.map((t) => t.why),
    ['protected-name', 'protected-pid'],
  );
  assert.equal(calls.executed.length, 0);
});

test('strict callers record a mismatch as unresolved, not refused', () => {
  const reused = row(3200, 1, T0 + 9_000_000, 'explorer.exe');
  const { deps } = harness([reused], []);
  const res = vk.verifiedKillSync(
    {
      targets: [{ pid: 3200, birth: at(T0), exe: 'cmd.exe' }],
      source: 'verify-command-runner',
      unverifiedAs: 'unresolved',
      selfPid: 42,
    },
    deps,
  );
  assert.equal(res.targets[0].result, 'unresolved');
  assert.equal(res.targets[0].why, 'birth-mismatch');
});
