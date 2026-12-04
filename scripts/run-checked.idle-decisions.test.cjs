#!/usr/bin/env node
/**
 * run-checked.idle-decisions.test.cjs
 *
 * Decision-level tests for run-checked's idle stop, run inside a vm with a
 * fake clock and a fake process table. The real-process tests live in
 * run-checked.idle.test.cjs.
 * Run with: node --test scripts/run-checked.idle-decisions.test.cjs
 */
'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const vk = require('./process-kill/verified-kill.cjs');

const SCRIPT = path.join(__dirname, 'run-checked.cjs');

/**
 * Run run-checked.cjs in a vm with `child` as the spawned command and fire one
 * idle tick.
 *
 * @param {object} child - Fake ChildProcess / 偽の子プロセス
 * @param {(now: () => number) => object} sharedFor - Builds the verified-kill stand-in / verified-kill の差し替え
 * @returns {Promise<{fakeProcess: object, output: string[], warnings: string[]}>} Run / 実行結果
 */
async function runIdle(child, sharedFor) {
  const output = [];
  const warnings = [];
  const fakeProcess = {
    argv: ['node', SCRIPT, '--heartbeat-ms', '0', '--idle-timeout-ms', '50', '--', 'command'],
    platform: 'linux',
    cwd: () => '.',
    stdout: { write: (line) => output.push(line) },
    stderr: { write: (line) => warnings.push(line) },
  };
  let idleTick;
  let now = 0;
  const shared = sharedFor(() => now, warnings);
  vm.runInNewContext(fs.readFileSync(SCRIPT, 'utf8'), {
    process: fakeProcess,
    Date: { now: () => now },
    Buffer,
    setInterval: (fn) => ((idleTick = fn), 1),
    clearInterval: () => {},
    setImmediate,
    setTimeout: (fn) => setImmediate(fn),
    clearTimeout: () => {},
    require: (name) => {
      if (name === 'node:child_process') return { spawn: () => child };
      if (name === 'node:fs')
        return { mkdirSync() {}, openSync() {}, writeSync() {}, closeSync() {} };
      if (name === './process-kill/verified-kill.cjs') return shared;
      return require(name);
    },
  });
  now = 50;
  idleTick();
  await new Promise((resolve) => setImmediate(() => setImmediate(() => setImmediate(resolve))));
  return { fakeProcess, output, warnings };
}

test('idle cutoff preserves refused and unresolved root decisions without sending a handle signal', async () => {
  const root = { pid: 42551, ppid: 1, birth: '1000', exe: 'node', cmd: 'node fixture' };
  for (const reason of ['protected-backend', 'table-unavailable']) {
    const child = Object.assign(new EventEmitter(), { ...root, unref() {} });
    const signals = [];
    child.kill = (signal) => signals.push(signal);
    const decisions = [];
    const { fakeProcess, output, warnings } = await runIdle(child, (now, warnings) => ({
      ...vk,
      recordSpawnIdentity: () => {},
      getSpawnIdentity: () => ({ identity: root }),
      awaitSpawnIdentity: async () => ({ identity: root }),
      readTableSync: () => ({ rows: [root], portOwners: [] }),
      verifiedKillSync: (request) => {
        decisions.push(
          vk.verifiedKillSync(request, {
            now,
            readTableSync: () => {
              if (reason === 'table-unavailable') throw new Error(reason);
              return { rows: [root], portOwners: [root.pid] };
            },
            executeSync: () => assert.fail('a refused root reached the stop executor'),
            audit: () => {},
            warn: (_message, { refused }) => warnings.push(refused[0].why),
          }),
        );
      },
    }));
    assert.equal(fakeProcess.exitCode, 124);
    assert.match(output.join(''), /no output for 50ms/);
    assert.deepEqual(warnings, [reason]);
    assert.equal(
      decisions[0].targets[0].result,
      reason === 'protected-backend' ? 'refused' : 'unresolved',
    );
    assert.deepEqual(signals, []);
  }
});

test('a root whose spawn identity was never recorded is re-read at stop time and stopped', async () => {
  // Task 1649 (D2): the background identity read can miss its 5 s ceiling on a
  // slow Windows runner; the stop then had no birth for the root and left the
  // silent command running as `no-identity`.
  const root = { pid: 42561, ppid: 1, birth: '2000', exe: 'node', cmd: 'node fixture' };
  const child = Object.assign(new EventEmitter(), {
    pid: root.pid,
    exitCode: null,
    signalCode: null,
    unref() {},
    kill: () => assert.fail('the stop must go through the verified kill'),
  });
  const executed = [];
  const decisions = [];
  const { fakeProcess } = await runIdle(child, (now) => ({
    ...vk,
    recordSpawnIdentity: () => {},
    readTableSync: () => ({ rows: [root], portOwners: [] }),
    verifiedKillSync: (request) => {
      decisions.push(
        vk.verifiedKillSync(request, {
          now,
          readTableSync: () => ({ rows: [root], portOwners: [], portOwnersKnown: true }),
          executeSync: (targets) => {
            executed.push(...targets);
            return targets.map(({ pid }) => ({ pid, result: 'killed' }));
          },
          audit: () => {},
          warn: () => {},
        }),
      );
    },
  }));
  assert.equal(fakeProcess.exitCode, 124);
  assert.deepEqual(
    executed.map(({ pid, birth }) => ({ pid, birth })),
    [{ pid: root.pid, birth: root.birth }],
  );
  assert.equal(decisions[0].targets[0].result, 'killed');
});

test('a root that exited before the stop-time re-read is not stopped', async () => {
  const root = { pid: 42571, ppid: 1, birth: '3000', exe: 'node', cmd: 'node fixture' };
  const child = Object.assign(new EventEmitter(), {
    pid: root.pid,
    exitCode: 0,
    signalCode: null,
    unref() {},
    kill: () => assert.fail('an exited root was signalled'),
  });
  const decisions = [];
  const { fakeProcess } = await runIdle(child, (now) => ({
    ...vk,
    recordSpawnIdentity: () => {},
    readTableSync: () => ({ rows: [root], portOwners: [] }),
    verifiedKillSync: (request) => {
      decisions.push(
        vk.verifiedKillSync(request, {
          now,
          readTableSync: () => ({ rows: [root], portOwners: [], portOwnersKnown: true }),
          executeSync: () => assert.fail('a PID read after exit reached the stop executor'),
          audit: () => {},
          warn: () => {},
        }),
      );
    },
  }));
  assert.equal(fakeProcess.exitCode, 124);
  assert.equal(decisions[0].targets[0].result, 'unresolved');
});

test('a stop-time re-read that throws falls back to the unresolved path', async () => {
  const root = { pid: 42581, ppid: 1, birth: '4000', exe: 'node', cmd: 'node fixture' };
  const child = Object.assign(new EventEmitter(), {
    pid: root.pid,
    exitCode: null,
    signalCode: null,
    unref() {},
    kill: () => assert.fail('the stop must go through the verified kill'),
  });
  const decisions = [];
  const { fakeProcess } = await runIdle(child, (now) => ({
    ...vk,
    recordSpawnIdentity: () => {},
    readTableSync: () => {
      throw new Error('table unavailable');
    },
    verifiedKillSync: (request) => {
      decisions.push(
        vk.verifiedKillSync(request, {
          now,
          readTableSync: () => ({ rows: [root], portOwners: [], portOwnersKnown: true }),
          executeSync: () => assert.fail('a root without identity reached the stop executor'),
          audit: () => {},
          warn: () => {},
        }),
      );
    },
  }));
  assert.equal(fakeProcess.exitCode, 124);
  assert.equal(decisions[0].targets[0].result, 'unresolved');
});
