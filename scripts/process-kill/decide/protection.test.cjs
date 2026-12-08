/**
 * process-kill/decide/protection tests
 *
 * Task 1858: Windows keeps ParentProcessId after the parent exits, so an
 * ancestor of the caller can point at a PID that was later given to the
 * caller's own child. That child must not be protected as an "ancestor".
 * Birth order alone never lifts a protection: a clock step makes a real parent
 * look younger than its child, so the caller's own spawn record is required.
 * No real process is killed: the table, the executor and the audit are injected.
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
// Loaded through the public module so the reproduction exercises the shipped entry.
const vk = require('../verified-kill.cjs');

const SCRIPT = path.join(__dirname, '..', '..', 'run-checked.cjs');
const T0 = Date.parse('2026-12-08T00:00:00Z');
// Requests carry no selfPid, as in production, so the caller is this process.
const SELF = process.pid;
const [GRAND, MID, PARENT, SHELL, NODE] = [4_000_100, 4_000_150, 4_000_200, 4_000_824, 4_000_708];

const row = (pid, ppid, order, exe = 'bash.exe') => ({
  pid,
  ppid,
  birth: order === null ? '' : vk.msToTicks(T0 + order * 1000),
  exe,
  cmd: exe,
});

/** Record `pid` as a child this process spawned, until the test ends. */
function spawned(t, pid) {
  const child = Object.assign(new EventEmitter(), { pid, exitCode: null, signalCode: null });
  vk.recordSpawnIdentitySync(child, () => ({ birth: '1', exe: 'cmd.exe' }));
  t.after(() => child.emit('exit'));
  return child;
}

function harness(rows) {
  const calls = { executed: [], audits: [] };
  const deps = {
    readTableSync: () => ({ rows, portOwners: [] }),
    readTable: async () => ({ rows, portOwners: [] }),
    executeSync: (targets) => {
      calls.executed.push(...targets.map((t) => t.pid));
      return targets.map((t) => ({ pid: t.pid, result: 'killed' }));
    },
    execute: async (targets) => deps.executeSync(targets),
    audit: (entry) => calls.audits.push(entry),
    warn: () => {},
    now: () => T0 + 60_000,
  };
  return { deps, calls };
}

function stop(rows, pid, extra = {}) {
  const { deps, calls } = harness(rows);
  const target = rows.find((r) => r.pid === pid);
  const result = vk.verifiedKillSync({ targets: [target], tree: true, ...extra }, deps);
  return { result, calls, outcome: result.targets.find((t) => t.pid === pid) };
}

function assertRefused(rows, pid, extra) {
  const { outcome, calls } = stop(rows, pid, extra);
  assert.equal(outcome.why, 'protected-pid', `pid ${pid}: ${JSON.stringify(outcome)}`);
  assert.equal(calls.executed.includes(pid), false, `pid ${pid} was executed`);
}

/** PARENT's own parent exited and our SHELL reused that PID. */
const reusedTable = (shell = 'cmd.exe') => [
  row(PARENT, SHELL, 1),
  row(SELF, PARENT, 2, 'node.exe'),
  row(SHELL, SELF, 3, shell),
  row(NODE, SHELL, 4, 'node.exe'),
];

test('stale ancestor ppid reused by our child no longer protects it', async (t) => {
  spawned(t, SHELL);
  // Windows and POSIX names: the decision has no platform branch.
  for (const shell of ['cmd.exe', 'sh']) {
    const { result, calls } = stop(reusedTable(shell), SHELL);
    assert.deepEqual(calls.executed, [SHELL, NODE], JSON.stringify(result.targets));
    assert.deepEqual(result.killed, [SHELL, NODE]);
  }
  const rows = reusedTable();
  const { deps } = harness(rows);
  const asyncResult = await vk.verifiedKill({ targets: [rows[2]], tree: true }, deps);
  assert.deepEqual(asyncResult.killed, [SHELL, NODE]);
  // The real parent below the stale link is still protected.
  assertRefused(rows, PARENT);
});

test('run-checked killTree stops a root whose pid was reused from a dead ancestor', (t) => {
  // main() records the spawn right after spawn(); killTree is what runs at the stop.
  const child = spawned(t, SHELL);
  const rows = reusedTable();
  const { deps, calls } = harness(rows);
  const shared = {
    getSpawnIdentity: () => ({ identity: rows[2] }),
    verifiedKillSync: (request) => vk.verifiedKillSync(request, deps),
  };
  const scriptRequire = createRequire(SCRIPT);
  const source = fs.readFileSync(SCRIPT, 'utf8').replace(/main\(\);\s*$/, 'killTree');
  const killTree = vm.runInNewContext(source, {
    require: (id) => (id === './process-kill/verified-kill.cjs' ? shared : scriptRequire(id)),
    process,
  });
  // The deadline is measured against the injected clock, not the real one.
  killTree(child, [], T0 + 90_000);
  assert.deepEqual(calls.executed, [SHELL, NODE], JSON.stringify(calls.audits[0]?.targets));
});

// Real ancestors whose births look inverted. None is a child this process spawned.
const CLOCK_COUNTEREXAMPLES = [
  {
    name: 'clock stepped back between the dev shell and the caller',
    rows: [row(GRAND, 1, 0), row(PARENT, GRAND, 9), row(SELF, PARENT, 2)],
    ancestors: [PARENT, GRAND],
  },
  {
    name: 'inversion in the middle of the chain keeps everything above it',
    rows: [row(GRAND, 1, 0), row(MID, GRAND, 9), row(PARENT, MID, 1), row(SELF, PARENT, 2)],
    ancestors: [PARENT, MID, GRAND],
  },
  {
    name: 'POSIX lstart across a daylight-saving boundary (parent an hour later)',
    rows: [row(GRAND, 1, 3600, 'sh'), row(PARENT, GRAND, 3601, 'sh'), row(SELF, PARENT, 2, 'node')],
    ancestors: [PARENT, GRAND],
  },
  {
    // Same shape as the reproduction: only the spawn record tells them apart.
    name: 'real parent with a ppid equal to the caller and a later birth',
    rows: [row(PARENT, SELF, 9), row(SELF, PARENT, 2)],
    ancestors: [PARENT],
  },
];

test('an inverted birth order alone never lifts an ancestor protection', async (t) => {
  // Owning an unrelated child must not weaken any ancestor.
  spawned(t, SHELL);
  for (const { name, rows, ancestors } of CLOCK_COUNTEREXAMPLES) {
    await t.test(name, () => ancestors.forEach((pid) => assertRefused(rows, pid)));
  }
});

test('the spawn record proves nothing about another caller', (t) => {
  // PARENT is our child here, and a real parent of the process named by selfPid.
  spawned(t, PARENT);
  const other = 4_000_900;
  assertRefused([row(PARENT, SELF, 9), row(other, PARENT, 2)], PARENT, { selfPid: other });
});

test('a child that has exited no longer counts as spawned', (t) => {
  spawned(t, SHELL).emit('exit');
  assertRefused(reusedTable(), SHELL);
});

test('caller, real parents and explicit protections stay refused', (t) => {
  spawned(t, SHELL);
  const real = [
    row(GRAND, 1, 0),
    row(PARENT, GRAND, 1),
    row(SELF, PARENT, 2, 'node.exe'),
    row(SHELL, SELF, 3, 'cmd.exe'),
  ];
  for (const pid of [SELF, PARENT, GRAND]) assertRefused(real, pid);
  assertRefused(reusedTable(), SHELL, { protectedPids: [SHELL] });
  const spared = stop(real, SHELL, { sparePids: [SHELL] });
  assert.equal(spared.outcome.why, 'spared');
  assert.deepEqual(spared.calls.executed, []);
});

test('a parent born at the same instant stays protected', (t) => {
  // Recorded as spawned too, so the birth condition itself is what keeps it.
  spawned(t, PARENT);
  assertRefused([row(PARENT, 1, 2), row(SELF, PARENT, 2)], PARENT);
});

test('an ancestor with an unknown birth stays protected', (t) => {
  // GRAND looks younger, but the link through PARENT cannot be dated.
  spawned(t, GRAND);
  assertRefused([row(GRAND, 1, 9), row(PARENT, GRAND, null), row(SELF, PARENT, 2)], GRAND);
});

test('a missing caller row keeps only the explicit protections', () => {
  const rows = [row(PARENT, 1, 1), row(SHELL, PARENT, 3, 'cmd.exe')];
  assert.deepEqual(stop(rows, PARENT).calls.executed, [PARENT, SHELL]);
  assertRefused(rows, PARENT, { protectedPids: [PARENT] });
});

test('a ppid cycle terminates', () => {
  assertRefused([row(PARENT, SELF, 2), row(SELF, PARENT, 2)], PARENT);
  assertRefused([row(PARENT, PARENT, 1), row(SELF, PARENT, 2)], PARENT);
});
