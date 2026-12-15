/** 偽のプロセス一覧と時計で、停止できなかった対象が合否に反映されることを確かめる。 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const vk = require('../../scripts/process-kill/verified-kill.cjs');
const devOwner = require('./dev-owner.cjs');
const devStop = require('./dev-stop.cjs');
const { world, BACKEND, FRONTEND } = require('./dev-stop-fixture.cjs');

const OPTS = { ports: [BACKEND, FRONTEND], requiredPorts: [BACKEND, FRONTEND], budgetMs: 30_000 };

const noAudit = () => {};
const ownerOpts = { source: 'dev-cleanup', backendPolicy: devOwner.ALLOW_OWN_BACKEND };
const root = { pid: 300, birth: '30', exe: 'cmd.exe' };
const processRows = [
  { ...root, ppid: 100 },
  { pid: 301, ppid: 300, birth: '31', exe: 'node.exe' },
  { pid: 302, ppid: 301, birth: '32', exe: 'node.exe' },
];
const outcome = (pid, result, why = null, disposition = 'settled') => ({
  spec: pid === root.pid ? 'pid-file' : 'descendant',
  pid,
  result,
  why,
  disposition,
});

function withFakeTable(overrides = {}) {
  return {
    ...ownerOpts,
    deps: {
      readTableSync: () => ({ rows: processRows, portOwners: [] }),
      executeSync: (targets) => targets.map(({ pid }) => ({ pid, result: 'killed' })),
      now: () => 0,
      audit: noAudit,
      warn: () => {},
      ...overrides,
    },
  };
}

const timeout = outcome(302, 'refused', 'kill-timeout', 'failed');

function runWithVerifiedKill(w, file, opts, extra = {}) {
  return devStop.stopDevStack(OPTS, {
    ...w.deps,
    ...extra,
    killPidFile: (info, context) =>
      context.name === file
        ? devOwner.killPidFileProcessDetailed(info, { ...opts, tree: context.tree })
        : w.deps.killPidFile(info, context),
  });
}

test('a failed postcss stop fails the stack even when both ports are free', () => {
  const w = world();
  w.listening.clear();
  const killPidFile = w.deps.killPidFile;
  const log = [];
  const r = devStop.stopDevStack(OPTS, {
    ...w.deps,
    log: (line) => log.push(line),
    killPidFile: (info, opts) => {
      if (opts.name !== 'frontend.pid') return killPidFile(info, opts);
      return { result: 'killed', failed: true, targets: [outcome(300, 'killed'), timeout] };
    },
  });
  assert.equal(r.ok, false);
  assert.deepEqual(r.busyPorts, []);
  assert.deepEqual(r.failedSteps, ['stop frontend.pid']);
  assert.deepEqual(
    r.steps.find((s) => s.step === 'stop frontend.pid'),
    {
      step: 'stop frontend.pid',
      result: 'killed',
      failed: true,
      targets: [outcome(300, 'killed'), timeout],
    },
  );
  assert.match(log.join('\n'), /pid=302.*refused.*kill-timeout/);
  assert.ok(w.files['frontend.pid']);
  assert.ok(w.calls.includes('kill-file backend.pid tree=true'));
  assert.ok(w.calls.includes('sweep'));
  assert.equal(r.steps.at(-1).step, 'release-ports');
});

test('the verified adapter propagates mixed tree results without relying on audit', () => {
  let executions = 0;
  const opts = withFakeTable({
    executeSync: (targets) => {
      executions++;
      assert.deepEqual(
        targets.map(({ pid }) => pid),
        [300, 301, 302],
      );
      return [outcome(300, 'killed'), outcome(301, 'refused', 'identity-changed'), timeout];
    },
  });
  const expected = {
    result: 'killed',
    failed: true,
    targets: [
      outcome(300, 'killed'),
      outcome(301, 'refused', 'identity-changed', 'protected'),
      timeout,
    ],
  };
  assert.deepEqual(devOwner.killPidFileProcessDetailed(root, opts), expected);
  assert.equal(executions, 1);
  assert.equal(devOwner.killPidFileProcess(root, opts), 'killed');
  assert.equal(executions, 2);

  const w = world({ files: { 'frontend.pid': root } });
  w.listening.clear();
  const log = [];
  const r = runWithVerifiedKill(w, 'frontend.pid', opts, {
    log: (line) => log.push(line),
  });
  assert.equal(executions, 3);
  assert.deepEqual(
    r.steps.find((s) => s.step === 'stop frontend.pid'),
    {
      step: 'stop frontend.pid',
      ...expected,
    },
  );
  assert.deepEqual(r.busyPorts, []);
  assert.equal(r.ok, false);
  assert.match(log.join('\n'), /pid=301.*refused.*identity-changed/);
  assert.match(log.join('\n'), /pid=302.*refused.*kill-timeout/);
});

test('valid identity mismatches are protected and invalid observed birth is a failure', () => {
  for (const [fields, why, disposition] of [
    [{ birth: '99' }, 'birth-mismatch', 'protected'],
    [{ exe: 'other.exe' }, 'exe-mismatch', 'protected'],
    [{ birth: '' }, 'birth-mismatch', 'failed'],
    [{ birth: 'invalid' }, 'birth-mismatch', 'failed'],
  ]) {
    const executeSync = test.mock.fn(() => []);
    const opts = withFakeTable({
      readTableSync: () => ({ rows: [{ ...root, ...fields }], portOwners: [] }),
      executeSync,
    });
    const w = world({ files: { 'frontend.pid': root } });
    w.listening.clear();
    const r = runWithVerifiedKill(w, 'frontend.pid', opts);
    assert.equal(executeSync.mock.callCount(), 0);
    assert.deepEqual(r.steps.find((s) => s.step === 'stop frontend.pid').targets, [
      outcome(300, 'refused', why, disposition),
    ]);
    assert.equal(r.ok, disposition === 'protected');
    assert.ok(w.files['frontend.pid']);
  }
});

test('a verified launcher refusal reaches the stack failure with both ports free', () => {
  const refuse = (why) => ({ executeSync: () => [{ pid: 300, result: 'refused', why }] });
  for (const [why, overrides, result = 'refused'] of [
    ['kill-timeout', refuse('kill-timeout')],
    ['table-unavailable', { readTableSync: () => null }],
    [
      'port-owners-unavailable',
      { readTableSync: () => ({ rows: processRows, portOwnersKnown: false }) },
      'unresolved',
    ],
    ['reread-failed', refuse('reread-failed')],
    ['not-executed', { executeSync: () => [] }],
    [null, { executeSync: () => [{ pid: 300 }] }],
  ]) {
    const w = world({ files: { 'dev.pid': root } });
    w.listening.clear();
    const opts = withFakeTable(overrides);
    const r = runWithVerifiedKill(w, 'dev.pid', opts);
    assert.deepEqual(r.steps[0].targets, [outcome(300, result, why, 'failed')]);
    assert.deepEqual(r.failedSteps, ['stop-dev-js']);
    assert.ok(w.calls.includes('sweep'));
    assert.deepEqual(r.busyPorts, []);
    assert.equal(r.ok, false);
  }
});

test('an expired budget reports failure without reading the process table', () => {
  const readTableSync = test.mock.fn(() => null);
  let now = 0;
  const clock = () => now;
  const budget = devOwner.withKillBudget(
    1,
    () => {
      now = 1;
      const opts = withFakeTable({ readTableSync, now: clock });
      const report = devOwner.killPidFileProcessDetailed(root, opts);
      assert.equal(report.failed, true);
      assert.deepEqual(report.targets, [outcome(300, 'refused', 'budget-exceeded', 'failed')]);
    },
    clock,
  );
  assert.equal(budget.exceeded, true);
  assert.equal(readTableSync.mock.callCount(), 0);
});

test('missing root reports failure while the old API still projects gone', (t) => {
  t.mock.method(vk, 'verifiedKillSync', () => ({ targets: [timeout] }));
  assert.deepEqual(devOwner.killPidFileProcessDetailed(root, ownerOpts), {
    result: 'gone',
    failed: true,
    targets: [timeout, outcome(300, 'refused', 'missing-root-result', 'failed')],
  });
  assert.equal(devOwner.killPidFileProcess(root, ownerOpts), 'gone');
  assert.deepEqual(devOwner.killPidFileProcessDetailed({ pid: 300 }, ownerOpts), {
    result: 'legacy',
    failed: false,
    targets: [],
  });
  assert.equal(vk.verifiedKillSync.mock.callCount(), 2);
});

test('a kill that throws is recorded, keeps its file and the stop goes on', () => {
  const w = world({ throwOn: ['frontend.pid'] });
  const r = devStop.stopDevStack(OPTS, w.deps);
  assert.match(r.steps.find((s) => s.step === 'stop frontend.pid').result, /^error kill failed/);
  assert.ok(!w.calls.includes('rm frontend.pid'));
  assert.ok(w.calls.includes('rm backend.pid'));
  assert.ok(w.calls.includes('kill-pid 301'), 'the port owner is still freed');
  assert.equal(w.alive(302), false);
  // The frontend shell (300) is still alive: free ports alone must not read as success.
  assert.equal(w.alive(300), true);
  assert.deepEqual(r.failedSteps, ['stop frontend.pid']);
  assert.equal(r.ok, false);
});

test('a PID file that cannot be removed does not end the stop', () => {
  const w = world();
  const removeFails = () => {
    throw new Error('EACCES: permission denied, unlink');
  };
  const r = devStop.stopDevStack(OPTS, { ...w.deps, removePidFile: removeFails });
  for (const pid of [100, 201, 202, 300, 301, 302]) assert.equal(w.alive(pid), false, `pid ${pid}`);
  assert.ok(w.calls.includes('sweep'));
  assert.match(r.steps.find((s) => s.step === 'remove dev.pid').result, /^error EACCES/);
  // Every process is stopped; only stale files remain, so the stop itself succeeded.
  assert.deepEqual(r.failedSteps, []);
  assert.equal(r.ok, true);
});

test('a stray sweep that throws is recorded and the ports are still checked', () => {
  const w = world({ files: { 'frontend.pid': null } });
  const sweepStrays = () => {
    throw new Error('CIM query failed');
  };
  const r = devStop.stopDevStack(OPTS, { ...w.deps, sweepStrays });
  assert.match(r.steps.find((s) => s.step === 'sweep-strays').result, /^error CIM/);
  assert.ok(w.calls.includes('kill-pid 301'));
  assert.deepEqual(r.failedSteps, ['sweep-strays']);
  assert.equal(r.ok, false);
});

test('free ports do not hide a process the stop failed to stop', () => {
  const jumpingClock = () => {
    let t = 0;
    return () => (t += 1_000);
  };
  const cases = [
    {
      name: 'the dev.js kill throws, so its watch and restart survive',
      over: { throwOn: ['dev.pid'] },
      deps: {},
      failed: ['stop-dev-js'],
    },
    {
      name: 'the stray sweep throws, so a port-less agent-worker may survive',
      over: {},
      deps: {
        sweepStrays: () => {
          throw new Error('CIM query failed');
        },
      },
      failed: ['sweep-strays'],
    },
    {
      name: 'the budget runs out before the PID-file trees are stopped',
      over: {},
      deps: { now: jumpingClock() },
      budgetMs: 1_500,
      failed: ['stop frontend.pid', 'stop backend.pid', 'sweep-strays'],
    },
  ];
  for (const c of cases) {
    const w = world(c.over);
    w.listening.clear(); // both ports already closed
    const r = devStop.stopDevStack(
      { ...OPTS, budgetMs: c.budgetMs ?? OPTS.budgetMs },
      { ...w.deps, ...c.deps },
    );
    assert.deepEqual(r.busyPorts, [], c.name);
    assert.deepEqual(r.failedSteps, c.failed, c.name);
    assert.equal(r.ok, false, c.name);
  }
});
