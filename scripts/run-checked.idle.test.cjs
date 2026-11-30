#!/usr/bin/env node
/**
 * run-checked.idle.test.cjs
 *
 * 2026-11-28: a verifier ran the whole backend suite through run-checked, four
 * files at a time. Four `bun test` runs printed their file header and then
 * nothing for 12 minutes, and run-checked waited on them forever (no timeout
 * by default), so the verify phase stalled. A command that stays silent past
 * the idle limit is now stopped with exit 124.
 * Run with: node --test scripts/run-checked.idle.test.cjs
 */
'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const vk = require('./process-kill/verified-kill.cjs');

const SCRIPT = path.join(__dirname, 'run-checked.cjs');
const NODE = JSON.stringify(process.execPath);

test('idle cutoff preserves refused and unresolved root decisions without sending a handle signal', async () => {
  const source = fs.readFileSync(SCRIPT, 'utf8');
  const root = { pid: 42551, ppid: 1, birth: '1000', exe: 'node', cmd: 'node fixture' };
  for (const reason of ['protected-backend', 'table-unavailable']) {
    const child = Object.assign(new EventEmitter(), { ...root, unref() {} });
    const signals = [];
    child.kill = (signal) => signals.push(signal);
    const output = [];
    const warnings = [];
    const decisions = [];
    const fakeProcess = {
      argv: ['node', SCRIPT, '--heartbeat-ms', '0', '--idle-timeout-ms', '50', '--', 'command'],
      platform: 'linux',
      cwd: () => '.',
      stdout: { write: (line) => output.push(line) },
      stderr: { write: (line) => warnings.push(line) },
    };
    let idleTick;
    let now = 0;
    vm.runInNewContext(source, {
      process: fakeProcess,
      Date: { now: () => now },
      Buffer,
      setInterval: (fn) => ((idleTick = fn), 1),
      clearInterval: () => {},
      setImmediate,
      setTimeout: (fn) => setImmediate(fn),
      require: (name) => {
        if (name === 'node:child_process') return { spawn: () => child };
        if (name === 'node:fs')
          return { mkdirSync() {}, openSync() {}, writeSync() {}, closeSync() {} };
        if (name !== './process-kill/verified-kill.cjs') return require(name);
        return {
          ...vk,
          recordSpawnIdentity: () => {},
          getSpawnIdentity: () => ({ identity: root }),
          awaitSpawnIdentity: async () => ({ identity: root }),
          readTableSync: () => ({ rows: [root], portOwners: [] }),
          verifiedKillSync: (request) => {
            decisions.push(
              vk.verifiedKillSync(request, {
                now: () => now,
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
        };
      },
    });
    now = 50;
    idleTick();
    await new Promise((resolve) => setImmediate(() => setImmediate(() => setImmediate(resolve))));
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

function run(args, env = process.env, timeout = 15000) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'run-checked-idle-'));
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd,
    encoding: 'utf8',
    timeout,
    env,
  });
}

test('a command silent past the idle limit is stopped with exit 124', () => {
  // Task 1575 (Q3): the silent node is really stopped, by identity and audited,
  // and is not left running after the wrapper exits.
  const auditDir = fs.mkdtempSync(path.join(os.tmpdir(), 'run-checked-idle-audit-'));
  const record = path.join(auditDir, 'identity.json');
  const fixture = path.join(auditDir, 'silent.cjs');
  fs.writeFileSync(
    fixture,
    // NOTE: The idle limit here is 8 s, not 3 s. The identity read before the
    // header is a PowerShell CIM query that took over 3 s on the Windows CI
    // runner, so a 3 s limit stopped the fixture before it printed anything
    // (PR #1795, 2026-11-30).
    `
    const row = require(${JSON.stringify(require.resolve('./process-kill/verified-kill.cjs'))}).readIdentitySync(process.pid);
    if (!row?.birth || !row.exe || !row.cmd) throw new Error('missing process identity');
    require('node:fs').writeFileSync(${JSON.stringify(record)}, JSON.stringify(row));
    console.log('header:' + process.pid);
    setTimeout(() => {}, 30000);
  `,
  );
  const silent = `${NODE} "${fixture}"`;
  const { status, stdout } = run(
    ['--idle-timeout-ms', '8000', '--', silent],
    { ...process.env, RAPITAS_KILL_AUDIT_DIR: auditDir },
    40000,
  );
  assert.equal(status, 124);
  assert.match(stdout, /no output for 8000ms/);
  assert.match(stdout, /exitCode=124 \(idle\)/);
  const identity = JSON.parse(fs.readFileSync(record, 'utf8'));
  assert.match(stdout, new RegExp(`header:${identity.pid}\\b`));
  const after = vk.readTableSync({ pids: [identity.pid] });
  for (const row of after.rows.filter((current) => current.pid === identity.pid)) {
    assert.ok(row.birth && row.exe && row.cmd, '再観測で身元を確認できません');
    assert.notEqual(vk.identityMismatch(identity, row, true), null);
  }
  const targets = fs
    .readdirSync(auditDir)
    .filter((f) => f.endsWith('.ndjson'))
    .flatMap((f) => fs.readFileSync(path.join(auditDir, f), 'utf8').trim().split('\n'))
    .filter(Boolean)
    .map((l) => JSON.parse(l))
    .filter((e) => e.source === 'run-checked')
    .flatMap((e) => e.targets);
  assert.ok(
    targets.some(
      (t) =>
        t.pid === identity.pid &&
        t.birth === identity.birth &&
        vk.normExe(t.name) === vk.normExe(identity.exe) &&
        t.result === 'killed',
    ),
  );
});

test('a command that keeps printing is not stopped by the idle limit', () => {
  const chatty = `${NODE} -e "setInterval(()=>console.log(Date.now()),200),setTimeout(()=>process.exit(0),1500)"`;
  const { status, stdout } = run(['--idle-timeout-ms', '600', '--', chatty]);
  assert.equal(status, 0);
  assert.match(stdout, /exitCode=0/);
});

test('the idle limit is on by default and 0 turns it off', () => {
  const { status } = run(['--idle-timeout-ms', '0', '--', `${NODE} -e "setTimeout(()=>{},300)"`]);
  assert.equal(status, 0);
  const bad = run(['--idle-timeout-ms', 'NaN', '--', `${NODE} -e "0"`]);
  assert.equal(bad.status, 2);
});
