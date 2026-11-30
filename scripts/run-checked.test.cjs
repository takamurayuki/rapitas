#!/usr/bin/env node
/**
 * run-checked.test.cjs
 *
 * Node-test-runner suite for run-checked.cjs (bun/vitest-free by design so
 * this standalone tool can be verified without either test framework).
 * Run with: node --test scripts/run-checked.test.cjs
 */
'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const vk = require('./process-kill/verified-kill.cjs');

const SCRIPT = path.join(__dirname, 'run-checked.cjs');

test('S2 keeps protection and unresolved decisions final for the root', () => {
  const sent = [];
  const request = [];
  const root = { pid: 42551, birth: '1000', exe: 'node.exe' };
  const child = { ...root, exitCode: null, signalCode: null, kill: (signal) => sent.push(signal) };
  const shared = {
    ...vk,
    spawnIdentity: () => root,
    getSpawnIdentity: () => ({ identity: root }),
    appendKillAudit: () => {},
    verifiedKillSync: (input) => {
      request.push(input);
      return { killed: [42552], targets: [{ pid: root.pid, result }] };
    },
  };
  const source = fs
    .readFileSync(SCRIPT, 'utf8')
    .replace(/main\(\);\s*$/, '({ killTree, captureTree })');
  const { killTree } = vm.runInNewContext(source, {
    require: (id) => (id === './process-kill/verified-kill.cjs' ? shared : require(id)),
    process,
  });
  let result = 'refused';
  killTree(child, [{ pid: 42552, birth: '1001', exe: 'node.exe' }]);
  result = 'unresolved';
  killTree(child);
  assert.equal(request.length, 2);
  assert.deepEqual(sent, []);
});

test('S2 does not rediscover a rejected root PID through a remembered child', () => {
  const root = { pid: 42551, birth: '1000', exe: 'cmd.exe' };
  const child = { ...root, kill: () => assert.fail('拒否後に子ハンドルで停止した') };
  const remembered = { pid: 42552, ppid: 1, birth: '1001', exe: 'bun.exe', cmd: '' };
  const reused = { pid: root.pid, ppid: remembered.pid, birth: '1002', exe: 'node.exe', cmd: '' };
  const executed = [];
  const audit = [];
  const shared = {
    getSpawnIdentity: () => ({ identity: root }),
    verifiedKillSync: (request) =>
      vk.verifiedKillSync(request, {
        readTableSync: () => ({ rows: [remembered, reused], portOwners: [] }),
        executeSync: (targets) => {
          executed.push(...targets.map(({ pid }) => pid));
          return targets.map(({ pid }) => ({ pid, result: 'killed' }));
        },
        warn: () => {},
        audit: (entry) => audit.push(entry),
      }),
  };
  const source = fs.readFileSync(SCRIPT, 'utf8').replace(/main\(\);\s*$/, 'killTree');
  const killTree = vm.runInNewContext(source, {
    require: (id) => (id === './process-kill/verified-kill.cjs' ? shared : require(id)),
    process,
  });
  killTree(child, [remembered]);
  assert.deepEqual(executed, [remembered.pid]);
  const rootOutcomes = audit[0].targets.filter(({ pid }) => pid === root.pid);
  assert.equal(rootOutcomes.length, 1);
  assert.equal(rootOutcomes[0].result, 'unresolved');
  assert.equal(rootOutcomes[0].why, 'birth-mismatch');
});

test('S2 requires the recorded parent identity before selecting POSIX descendants', () => {
  const root = { pid: 42551, ppid: 1, birth: '1000', exe: 'node.exe', cmd: '' };
  const child = { pid: 42552, ppid: root.pid, birth: '1010', exe: 'bun.exe', cmd: '' };
  let observedRoot = root;
  let record = root;
  const shared = {
    ...vk,
    getSpawnIdentity: () => ({ identity: record }),
    readTableSync: () => ({ rows: [observedRoot, child], portOwners: [] }),
  };
  const source = fs.readFileSync(SCRIPT, 'utf8').replace(/main\(\);\s*$/, 'captureTree');
  const capture = vm.runInNewContext(source, {
    require: (id) => (id === './process-kill/verified-kill.cjs' ? shared : require(id)),
    process: { platform: 'linux' },
  });
  for (const current of [
    { ...root, birth: '1001' },
    { ...root, exe: 'other.exe' },
  ]) {
    observedRoot = current;
    assert.equal(capture(root).length, 0);
  }
  observedRoot = root;
  record = null;
  assert.equal(capture(root).length, 0);
  record = root;
  const candidates = capture(root);
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].exe, child.exe);
  let stops = 0;
  const report = vk.verifiedKillSync(
    { targets: candidates, selfPid: 42 },
    {
      readTableSync: () => ({ rows: [{ ...child, exe: 'other.exe' }], portOwners: [] }),
      executeSync: () => {
        stops++;
        return [];
      },
      audit: () => {},
      warn: () => {},
    },
  );
  assert.equal(report.targets[0].why, 'exe-mismatch');
  assert.equal(stops, 0);
});

test(
  'shell spawn failure retains exit 127 without writing to a closed log',
  { skip: process.platform !== 'win32' },
  () => {
    const { status, stderr, stdout } = run(['--', 'echo ok'], {
      env: {
        ...process.env,
        ComSpec: 'C:/missing-run-checked-shell.exe',
        COMSPEC: 'C:/missing-run-checked-shell.exe',
      },
      timeout: 10000,
    });
    assert.equal(status, 127);
    assert.match(stderr, /failed to spawn command/);
    assert.doesNotMatch(stderr, /EBADF/);
    assert.match(stdout, /exitCode=127/);
  },
);

/** Runs run-checked.cjs inside a fresh temp cwd so .verification-logs never pollutes the repo. */
function run(args, options = {}) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'run-checked-test-'));
  const result = spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd,
    encoding: 'utf8',
    ...options,
  });
  return { ...result, cwd };
}

test('exit 0: wrapper exit code matches the successful child', () => {
  const { status, stdout } = run([
    '--',
    `${JSON.stringify(process.execPath)} -e "console.log(42)"`,
  ]);
  assert.equal(status, 0);
  assert.match(stdout, /42/);
  assert.match(stdout, /\[RUN-CHECKED\] exitCode=0/);
});

test('exit 1: wrapper exit code matches the failing child (no pipe involved)', () => {
  const { status, stdout } = run([
    '--',
    `${JSON.stringify(process.execPath)} -e "process.exit(1)"`,
  ]);
  assert.equal(status, 1);
  assert.match(stdout, /\[RUN-CHECKED\] exitCode=1/);
});

test('no output: wrapper still resolves with the child exit code', () => {
  const { status } = run(['--', `${JSON.stringify(process.execPath)} -e "process.exit(0)"`]);
  assert.equal(status, 0);
});

test('regression: a failing command followed by a pipe never reports exit 0', () => {
  // This is the exact bug (task 916): `false | tail -1` exits 0 under Git Bash.
  // run-checked.cjs must never let that pattern through as success.
  const { status, stderr } = run(['--', 'exit 1 | tail -1']);
  assert.notEqual(status, 0);
  assert.equal(status, 2);
  assert.match(stderr, /rejected/);
});

test('rejects semicolon-chained commands (exit 2, command never runs)', () => {
  const { status } = run(['--', 'exit 1 ; echo masked']);
  assert.equal(status, 2);
});

test('rejects && / || compound commands (exit 2, command never runs)', () => {
  assert.equal(run(['--', 'exit 1 && echo masked']).status, 2);
  assert.equal(run(['--', 'exit 1 || echo masked']).status, 2);
});

test('single ampersand and newline cannot hide a failed first command', () => {
  const failing = `"${process.execPath}" -e "process.exit(7)"`;
  for (const separator of [' & ', '\n', '\r\n']) {
    const result = run(['--', `${failing}${separator}echo masked`]);
    assert.equal(result.status, 2);
    assert.doesNotMatch(result.stdout, /masked/);
  }
});

test('large output: console shows only the tail, full output is preserved in the log file', () => {
  const script = `${JSON.stringify(process.execPath)} -e "Array.from({length:500}).forEach((_,i)=>console.log('line'+i))"`;
  const { status, stdout, cwd } = run(['--tail-lines', '5', '--', script]);
  assert.equal(status, 0);
  assert.match(stdout, /output truncated/);
  assert.match(stdout, /line499/);
  assert.doesNotMatch(stdout, /line0\n/);
  const logDir = path.join(cwd, '.verification-logs');
  const [logFile] = fs.readdirSync(logDir);
  const logContent = fs.readFileSync(path.join(logDir, logFile), 'utf8');
  assert.match(logContent, /line0\n/);
  assert.match(logContent, /line499/);
});

test('heartbeat: long-running command emits progress lines before completion', () => {
  const script = `${JSON.stringify(process.execPath)} -e "setTimeout(()=>{}, 900)"`;
  const { status, stdout } = run(['--heartbeat-ms', '300', '--', script]);
  assert.equal(status, 0);
  const heartbeats = stdout.match(/\[RUN-CHECKED\] heartbeat/g) || [];
  assert.ok(heartbeats.length >= 1, 'expected at least one heartbeat line');
});

test('timeout: exit code is 124 and the child is killed before it can finish', () => {
  const script = `${JSON.stringify(process.execPath)} -e "setTimeout(()=>{}, 5000)"`;
  const { status, stdout } = run(['--timeout-ms', '400', '--', script]);
  assert.equal(status, 124);
  assert.match(stdout, /timeout/);
});

test('malformed invocation (missing --) is rejected with exit 2', () => {
  const { status, stderr } = run(['echo', 'hi']);
  assert.equal(status, 2);
  assert.match(stderr, /Usage/);
});

test('invalid numeric and unknown options fail before command execution', () => {
  for (const args of [
    ['--timeout-ms', 'NaN'],
    ['--heartbeat-ms', '-1'],
    ['--tail-lines', '0'],
    ['--timeout-ms', '2147483648'],
    ['--unknown', '1'],
  ]) {
    assert.equal(run([...args, '--', 'echo should-not-run']).status, 2);
  }
});

test('split UTF-8 bytes survive in full log and console', () => {
  const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'run-checked-utf8-'));
  const fixture = path.join(fixtureDir, 'split.cjs');
  fs.writeFileSync(
    fixture,
    "const b = Buffer.from('日本語'); process.stdout.write(b.subarray(0, 1)); setTimeout(() => process.stdout.write(b.subarray(1)), 150);",
  );
  const { status, stdout, cwd } = run(['--', `"${process.execPath}" "${fixture}"`]);
  assert.equal(status, 0);
  assert.ok(stdout.includes('日本語'));
  const logDir = path.join(cwd, '.verification-logs');
  const log = fs.readFileSync(path.join(logDir, fs.readdirSync(logDir)[0]));
  assert.ok(log.includes(Buffer.from('日本語')));
  assert.ok(!log.includes(Buffer.from('\ufffd')));
});

test('newline-free output is bounded on console but retained in full log', () => {
  const { status, stdout, cwd } = run([
    '--',
    `"${process.execPath}" -e "process.stdout.write('x'.repeat(2000000))"`,
  ]);
  assert.equal(status, 0);
  assert.ok(stdout.length < 67000);
  const logDir = path.join(cwd, '.verification-logs');
  const log = fs.readFileSync(path.join(logDir, fs.readdirSync(logDir)[0]), 'utf8');
  assert.ok(log.includes('x'.repeat(2000000)));
});

test('timeout terminates a grandchild, including one ignoring SIGTERM', () => {
  // Task 1575 (Q3): the kill goes through the shared identity-verified kill,
  // is audited as killed, and leaves nothing the test started alive.
  const auditDir = fs.mkdtempSync(path.join(os.tmpdir(), 'run-checked-audit-'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'run-checked-tree-'));
  const grandchildRecord = path.join(dir, 'child.json');
  const parentRecord = path.join(dir, 'parent.json');
  const shared = JSON.stringify(require.resolve('./process-kill/verified-kill.cjs'));
  const record = (filename) =>
    `const row = require(${shared}).readIdentitySync(process.pid); if (!row?.birth || !row.exe || !row.cmd) throw new Error('missing process identity'); require('node:fs').writeFileSync(${JSON.stringify(filename)}, JSON.stringify(row));`;
  const grandchild = path.join(dir, 'grandchild.cjs');
  const parent = path.join(dir, 'parent.cjs');
  fs.writeFileSync(
    grandchild,
    `${record(grandchildRecord)} process.on('SIGTERM', () => {}); setTimeout(() => {}, 18000);`,
  );
  fs.writeFileSync(
    parent,
    `${record(parentRecord)} require('node:child_process').spawn(process.execPath, [${JSON.stringify(grandchild)}], {stdio: 'inherit'}); setTimeout(() => {}, 18000);`,
  );
  const result = run(['--timeout-ms', '6000', '--', `"${process.execPath}" "${parent}"`], {
    timeout: 24000,
    env: { ...process.env, RAPITAS_KILL_AUDIT_DIR: auditDir },
  });
  assert.equal(result.status, 124);
  const owned = [parentRecord, grandchildRecord].map((file) =>
    JSON.parse(fs.readFileSync(file, 'utf8')),
  );
  const after = vk.readTableSync({ pids: owned.map((row) => row.pid) });
  const killed = auditTargets(auditDir).filter((t) => t.result === 'killed');
  for (const identity of owned) {
    assert.ok(
      killed.some(
        (t) =>
          t.pid === identity.pid &&
          t.birth === identity.birth &&
          vk.normExe(t.name) === vk.normExe(identity.exe),
      ),
    );
    for (const row of after.rows.filter((current) => current.pid === identity.pid)) {
      assert.ok(row.birth && row.exe && row.cmd, '再観測で身元を確認できません');
      assert.notEqual(vk.identityMismatch(identity, row, true), null);
    }
  }
});

/** Every audit target run-checked wrote under `dir`. */
function auditTargets(dir) {
  return fs
    .readdirSync(dir)
    .flatMap((f) => fs.readFileSync(path.join(dir, f), 'utf8').trim().split('\n'))
    .filter(Boolean)
    .map((l) => JSON.parse(l))
    .filter((e) => e.source === 'run-checked')
    .flatMap((e) => e.targets);
}
