/**
 * process-kill/decide/protection tests
 *
 * Task 1858: Windows keeps ParentProcessId after the parent exits, so an
 * ancestor of the caller can point at a PID that was later given to the
 * caller's own child. That child must not be protected as an "ancestor", while
 * the caller, its real ancestors and explicit protections stay refused.
 * No real process is killed: the table, the executor and the audit are injected.
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
// Loaded through the public module so the reproduction exercises the shipped entry.
const vk = require('../verified-kill.cjs');

const SCRIPT = path.join(__dirname, '..', '..', 'run-checked.cjs');
const T0 = Date.parse('2026-12-08T00:00:00Z');
const row = (pid, ppid, order, exe) => ({
  pid,
  ppid,
  birth: order === null ? '' : vk.msToTicks(T0 + order * 1000),
  exe,
  cmd: exe,
});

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

/** 200 is the caller's parent; 200's own parent exited and 8244 reused that PID. */
const reusedTable = (shell = 'cmd.exe') => [
  row(200, 8244, 1, 'bash.exe'),
  row(300, 200, 2, 'node.exe'),
  row(8244, 300, 3, shell),
  row(7080, 8244, 4, 'node.exe'),
];

function stop(rows, pid, extra = {}) {
  const { deps, calls } = harness(rows);
  const target = rows.find((r) => r.pid === pid);
  const result = vk.verifiedKillSync(
    { targets: [target], tree: true, selfPid: 300, ...extra },
    deps,
  );
  return { result, calls, outcome: result.targets.find((t) => t.pid === pid) };
}

test('stale ancestor ppid reused by our child no longer protects it', async () => {
  // Windows and POSIX names: the decision has no platform branch.
  for (const shell of ['cmd.exe', 'sh']) {
    const { result, calls } = stop(reusedTable(shell), 8244);
    assert.deepEqual(calls.executed, [8244, 7080], JSON.stringify(result.targets));
    assert.deepEqual(result.killed, [8244, 7080]);
  }
  const rows = reusedTable();
  const { deps } = harness(rows);
  const asyncResult = await vk.verifiedKill(
    { targets: [rows[2]], tree: true, selfPid: 300 },
    deps,
  );
  assert.deepEqual(asyncResult.killed, [8244, 7080]);
  // The real parent below the stale link is still protected.
  assert.equal(stop(rows, 200).outcome.why, 'protected-pid');
});

test('run-checked killTree stops a root whose pid was reused from a dead ancestor', () => {
  // killTree passes no selfPid, so the caller row must use this process's pid.
  const [parent, shellPid, nodePid] = [4_000_001, 4_000_002, 4_000_003];
  const root = row(shellPid, process.pid, 3, 'cmd.exe');
  const { deps, calls } = harness([
    row(parent, shellPid, 1, 'bash.exe'),
    row(process.pid, parent, 2, 'node.exe'),
    root,
    row(nodePid, shellPid, 4, 'node.exe'),
  ]);
  const shared = {
    getSpawnIdentity: () => ({ identity: root }),
    verifiedKillSync: (request) => vk.verifiedKillSync(request, deps),
  };
  const scriptRequire = createRequire(SCRIPT);
  const source = fs.readFileSync(SCRIPT, 'utf8').replace(/main\(\);\s*$/, 'killTree');
  const killTree = vm.runInNewContext(source, {
    require: (id) => (id === './process-kill/verified-kill.cjs' ? shared : scriptRequire(id)),
    process,
  });
  // The deadline is measured against the injected clock, not the real one.
  killTree({ pid: shellPid }, [], T0 + 90_000);
  assert.deepEqual(calls.executed, [shellPid, nodePid], JSON.stringify(calls.audits[0]?.targets));
});

test('caller, real parents and explicit protections stay refused', () => {
  const real = [
    row(100, 1, 0, 'bash.exe'),
    row(200, 100, 1, 'bash.exe'),
    row(300, 200, 2, 'node.exe'),
    row(8244, 300, 3, 'cmd.exe'),
  ];
  for (const pid of [300, 200, 100]) {
    const { outcome, calls } = stop(real, pid);
    assert.equal(outcome.why, 'protected-pid', `pid ${pid}`);
    assert.equal(calls.executed.includes(pid), false, `pid ${pid}`);
  }
  const explicit = stop(reusedTable(), 8244, { protectedPids: [8244] });
  assert.equal(explicit.outcome.why, 'protected-pid');
  assert.deepEqual(explicit.calls.executed, []);
  const spared = stop(real, 8244, { sparePids: [8244] });
  assert.equal(spared.outcome.why, 'spared');
  assert.deepEqual(spared.calls.executed, []);
});

test('a parent born at the same instant stays protected', () => {
  const rows = [row(200, 1, 2, 'bash.exe'), row(300, 200, 2, 'node.exe')];
  const { outcome, calls } = stop(rows, 200);
  assert.equal(outcome.why, 'protected-pid');
  assert.deepEqual(calls.executed, []);
});

test('an ancestor with an unknown birth stays protected', () => {
  // 100 looks younger than the caller, but the link through 200 cannot be dated.
  const rows = [
    row(100, 1, 9, 'bash.exe'),
    row(200, 100, null, 'bash.exe'),
    row(300, 200, 2, 'node.exe'),
  ];
  const { outcome, calls } = stop(rows, 100);
  assert.equal(outcome.why, 'protected-pid');
  assert.deepEqual(calls.executed, []);
});

test('a missing caller row keeps only the explicit protections', () => {
  const rows = [row(200, 1, 1, 'bash.exe'), row(8244, 200, 3, 'cmd.exe')];
  assert.deepEqual(stop(rows, 200).calls.executed, [200, 8244]);
  const explicit = stop(rows, 200, { protectedPids: [200] });
  assert.equal(explicit.outcome.why, 'protected-pid');
  assert.deepEqual(explicit.calls.executed, []);
});

test('a ppid cycle terminates', () => {
  const rows = [row(200, 300, 2, 'bash.exe'), row(300, 200, 2, 'node.exe')];
  assert.equal(stop(rows, 200).outcome.why, 'protected-pid');
  const selfParent = [row(200, 200, 1, 'bash.exe'), row(300, 200, 2, 'node.exe')];
  assert.equal(stop(selfParent, 200).outcome.why, 'protected-pid');
});
