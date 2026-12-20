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
const { shouldStopForIdle, idleTickMs } = require('./run-checked/idle.cjs');

const SCRIPT = path.join(__dirname, 'run-checked.cjs');

/**
 * Run run-checked.cjs in a vm with `child` as the spawned command and fire one
 * idle tick.
 *
 * @param {object} child - Fake ChildProcess / 偽の子プロセス
 * @param {(now: () => number) => object} sharedFor - Builds the verified-kill stand-in / verified-kill の差し替え
 * @param {{tickAt?: number, limitMs?: number, outputAt?: number[]}} [clock] - Fake times of the tick, the idle limit and child output events / tick の時刻・上限・子の出力の時刻
 * @returns {Promise<{fakeProcess: object, output: string[], warnings: string[]}>} Run / 実行結果
 */
async function runIdle(child, sharedFor, { tickAt = 50, limitMs = 50, outputAt = [] } = {}) {
  const output = [];
  const warnings = [];
  const fakeProcess = {
    argv: [
      'node',
      SCRIPT,
      '--heartbeat-ms',
      '0',
      '--idle-timeout-ms',
      String(limitMs),
      '--',
      'command',
    ],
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
  for (const at of outputAt) {
    now = at;
    child.stdout?.emit('data', Buffer.from('x'));
  }
  now = tickAt;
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

/**
 * Fire one idle tick at a fake time against a command that never exits.
 *
 * @param {number} tickAt - Fake time of the tick, ms after spawn / tick の時刻
 * @param {number[]} [outputAt] - Fake times at which the command prints / 出力する時刻
 * @returns {Promise<{fakeProcess: object, output: string[]}>} Run / 実行結果
 */
async function tickAgainstSilentCommand(tickAt, outputAt = []) {
  const root = { pid: 42591, ppid: 1, birth: '5000', exe: 'node', cmd: 'node fixture' };
  const child = Object.assign(new EventEmitter(), {
    pid: root.pid,
    exitCode: null,
    signalCode: null,
    stdout: Object.assign(new EventEmitter(), { destroy() {} }),
    stderr: Object.assign(new EventEmitter(), { destroy() {} }),
    unref() {},
    kill() {},
  });
  return runIdle(
    child,
    () => ({
      ...vk,
      recordSpawnIdentity: () => {},
      readTableSync: () => ({ rows: [root], portOwners: [] }),
      verifiedKillSync: () => {},
    }),
    { tickAt, limitMs: 50, outputAt },
  );
}

// NOTE: The comparison is `elapsed < limit` => keep running, so an interval equal
// to the limit stops the command. Pinned as the current behaviour (task 1940).
test('idle stop: an interval just under the limit does not stop the command', async () => {
  const { fakeProcess, output } = await tickAgainstSilentCommand(49);
  assert.equal(fakeProcess.exitCode, undefined);
  assert.doesNotMatch(output.join(''), /no output for/);
});

test('idle stop: an interval over the limit stops with 124', async () => {
  const { fakeProcess, output } = await tickAgainstSilentCommand(51);
  assert.equal(fakeProcess.exitCode, 124);
  assert.match(output.join(''), /no output for 50ms/);
});

test('idle stop: an interval equal to the limit stops with 124', async () => {
  const { fakeProcess } = await tickAgainstSilentCommand(50);
  assert.equal(fakeProcess.exitCode, 124);
});

// NOTE: Each output must move the idle clock; these go through the real data handler.
test('idle stop: printing keeps the command alive, measured from the last output', async () => {
  const keep = await tickAgainstSilentCommand(89, [40, 80]);
  assert.equal(keep.fakeProcess.exitCode, undefined);
  const justUnder = await tickAgainstSilentCommand(89, [40]);
  assert.equal(justUnder.fakeProcess.exitCode, undefined);
});

test('idle stop: an interval from the last output equal to or over the limit stops with 124', async () => {
  assert.equal((await tickAgainstSilentCommand(90, [40])).fakeProcess.exitCode, 124);
  assert.equal((await tickAgainstSilentCommand(91, [40])).fakeProcess.exitCode, 124);
});

test('shouldStopForIdle decides from the clock it is given', () => {
  assert.equal(shouldStopForIdle(999, 400, 600), false);
  assert.equal(shouldStopForIdle(1000, 400, 600), true);
  assert.equal(shouldStopForIdle(1001, 400, 600), true);
});

test('shouldStopForIdle returns false when the limit is 0', () => {
  assert.equal(shouldStopForIdle(1e9, 0, 0), false);
});

test('idleTickMs clamps to 50 and 1000', () => {
  assert.equal(idleTickMs(600), 150);
  assert.equal(idleTickMs(100), 50);
  assert.equal(idleTickMs(100000), 1000);
});
