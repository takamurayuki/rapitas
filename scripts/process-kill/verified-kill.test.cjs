/**
 * verified-kill tests
 *
 * The decision rules, PID reuse refusal, tree ordering, audit format and the
 * time budget. No real process is killed: the table reader, the executor and
 * the audit writer are injected.
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vk = require('./verified-kill.cjs');

const T0 = Date.parse('2026-11-27T20:00:00Z');
const at = (ms) => vk.msToTicks(ms);
const row = (pid, ppid, bornMs, exe, cmd = exe) => ({ pid, ppid, birth: at(bornMs), exe, cmd });

function harness(rows, opts = {}) {
  const calls = { executed: [], audits: [], warns: [] };
  const deps = {
    readTableSync: () => {
      if (opts.tableFails) throw new Error('powershell timeout');
      return { rows, portOwners: opts.portOwners || [] };
    },
    readTable: async () => deps.readTableSync(),
    executeSync: (targets) => {
      calls.executed.push(...targets);
      return targets.map((t) => ({ pid: t.pid, result: 'killed' }));
    },
    execute: async (targets) => deps.executeSync(targets),
    audit: (entry) => calls.audits.push(entry),
    warn: (msg, detail) => calls.warns.push({ msg, detail }),
    now: () => opts.now ?? T0 + 60_000,
  };
  return { deps, calls };
}

test('runtime preserves the original birth and requires a recorded executable', () => {
  const { deps, calls } = harness([row(100, 1, T0 + 500, 'bun.exe')]);
  const request = { source: 'runtime-smoke', selfPid: 9, unverifiedAs: 'unresolved' };
  const missing = vk.verifiedKillSync({ ...request, targets: [{ pid: 100, birth: at(T0) }] }, deps);
  assert.deepEqual(missing.killed, []);
  assert.equal(missing.targets[0].why, 'missing-exe');
  vk.verifiedKillSync({ ...request, targets: [{ pid: 100, birth: at(T0), exe: 'bun' }] }, deps);
  assert.equal(calls.executed[0].birth, at(T0));
});

test('strict identity rejects a same-name PID reused within a second', () => {
  const { deps, calls } = harness([row(100, 1, T0 + 500, 'bun.exe')]);
  const result = vk.verifiedKillSync(
    {
      targets: [{ pid: 100, birth: at(T0), exe: 'bun' }],
      selfPid: 9,
      strictBirth: true,
      unverifiedAs: 'unresolved',
    },
    deps,
  );
  assert.equal(result.targets[0].why, 'birth-mismatch');
  assert.equal(calls.executed.length, 0);
});

test('開発環境の PID ファイルと同名でも起動時刻が変われば停止しない', () => {
  const { deps, calls } = harness([row(100, 1, T0 + 500, 'node.exe')]);
  const result = vk.verifiedKillSync(
    {
      targets: [{ pid: 100, birth: at(T0), exe: 'node.exe', spec: 'pid-file' }],
      selfPid: 9,
      source: 'dev:agent-pid-file',
    },
    deps,
  );
  assert.deepEqual(calls.executed, []);
  assert.equal(result.targets[0].why, 'birth-mismatch');
  assert.equal(calls.warns.length, 1);
});

test('owner cleanup refreshes cached listeners and requires a definitive result', () => {
  const rows = [row(100, 1, T0, 'node.exe')];
  const { deps, calls } = harness(rows);
  const request = {
    targets: [rows[0]],
    selfPid: 9,
    source: 'frontend:owner-exit',
    requirePortOwners: true,
    table: { rows, portOwners: [], portOwnersKnown: true },
  };
  deps.readTableSync = () => ({ rows, portOwners: [], portOwnersKnown: false });
  assert.equal(vk.verifiedKillSync(request, deps).targets[0].why, 'port-owners-unavailable');
  deps.readTableSync = () => ({ rows, portOwners: [100], portOwnersKnown: true });
  assert.equal(vk.verifiedKillSync(request, deps).targets[0].why, 'protected-backend');
  assert.equal(calls.executed.length, 0);
  deps.readTableSync = () => ({ rows, portOwners: [], portOwnersKnown: true });
  assert.deepEqual(vk.verifiedKillSync(request, deps).killed, [100]);
});

test('a failed listener lookup does not authorize a normal protected stop', () => {
  const rows = [row(100, 1, T0, 'node.exe')];
  const { deps, calls } = harness(rows);
  deps.readTableSync = () => ({ rows, portOwners: [], portOwnersKnown: false });
  const report = vk.verifiedKillSync({ targets: rows, source: 'run-checked', selfPid: 9 }, deps);
  assert.deepEqual(calls.executed, []);
  assert.equal(report.targets[0].why, 'port-owners-unavailable');
});

test('起動時刻が一致しない場合も 3001 の待受を保護する', () => {
  const current = row(100, 1, T0 + 2_000, 'bun.exe');
  const { deps, calls } = harness([current], { portOwners: [100] });
  const report = vk.verifiedKillSync(
    {
      targets: [{ ...current, birth: at(T0), spec: 'root' }],
      source: 'verify-command-runner',
      selfPid: 9,
    },
    deps,
  );
  assert.deepEqual(calls.executed, []);
  assert.equal(report.targets[0].why, 'protected-backend');
  assert.equal(calls.warns.length, 1);
});

test('a backend stop source must verify a command-line marker for the port owner', () => {
  const rows = [row(100, 1, T0, 'bun.exe', '')];
  const { deps, calls } = harness(rows, { portOwners: [100] });
  const report = vk.verifiedKillSync(
    {
      targets: rows,
      selfPid: 9,
      source: 'dev-cleanup',
      backendPolicy: 'allow-verified-own-backend',
    },
    deps,
  );
  assert.deepEqual(calls.executed, []);
  assert.equal(report.targets[0].why, 'not-own-backend');
});

test(
  'Windows rechecks the listener with the verified handle and audits the exact arguments',
  {
    skip: process.platform !== 'win32',
  },
  () => {
    const rows = [row(100, 1, T0, 'node.exe')];
    const { deps, calls } = harness(rows);
    const { executeKillsSync } = require('./process-table.cjs');
    let invocation;
    vk.bindChildProcess({
      spawnSync: (exe, args) => {
        invocation = { exe, args };
        const script = args.at(-1);
        const held = script.indexOf('$null = $p.Handle');
        const listener = script.indexOf('LocalPort = 3001 AND State = 2');
        const stopped = script.indexOf('$p.Kill()');
        assert.ok(held >= 0 && held < listener && listener < stopped);
        assert.match(script, /\$owners -contains \$h\[0\]/);
        assert.match(script, /port-owners-unavailable/);
        return {
          stdout: JSON.stringify([{ pid: 100, result: 'refused', why: 'protected-backend' }]),
        };
      },
    });
    try {
      const report = vk.verifiedKillSync(
        { targets: rows, selfPid: 9, source: 'frontend:owner-exit', requirePortOwners: true },
        {
          ...deps,
          readTableSync: () => ({ rows, portOwners: [], portOwnersKnown: true }),
          executeSync: executeKillsSync,
        },
      );
      assert.deepEqual(report.killed, []);
      assert.equal(report.targets[0].why, 'protected-backend');
      assert.equal(calls.audits[0].command, [invocation.exe, ...invocation.args].join(' '));
      assert.equal(calls.warns.length, 1);
    } finally {
      vk.bindChildProcess(null);
    }
  },
);

test('kills when the exact identity matches (birth within 1 s, same exe)', () => {
  const { deps, calls } = harness([row(100, 1, T0 + 900, 'bun.exe')]);
  const res = vk.verifiedKillSync(
    { targets: [{ pid: 100, birth: at(T0), exe: 'bun.exe' }], source: 'test', selfPid: 9 },
    deps,
  );
  assert.deepEqual(res.killed, [100]);
  assert.deepEqual(calls.executed, [{ pid: 100, birth: at(T0), exe: 'bun' }]);
});

test('the 1 s boundary: 1.5 s apart is another process, 0.9 s apart is the same', () => {
  assert.equal(vk.birthsMatch(at(T0), at(T0 + 900)), true);
  assert.equal(vk.birthsMatch(at(T0), at(T0 + 1000)), true);
  assert.equal(vk.birthsMatch(at(T0), at(T0 + 1500)), false);
  assert.equal(vk.birthsMatch(at(T0 + 1500), at(T0)), false);
  assert.equal(vk.birthsMatch('', at(T0)), false);
});

test('refuses a PID reused 1 s after spawn by another exe (R6), and warns', () => {
  // The old 35 s spawn window accepted this one: PID 100 is notepad now.
  const { deps, calls } = harness([row(100, 1, T0 + 1000, 'notepad.exe')]);
  const res = vk.verifiedKillSync(
    { targets: [{ pid: 100, birth: at(T0), exe: 'cmd.exe' }], source: 'test', selfPid: 9 },
    deps,
  );
  assert.deepEqual(res.killed, []);
  assert.equal(calls.executed.length, 0);
  assert.equal(res.targets[0].result, 'refused');
  assert.equal(res.targets[0].why, 'exe-mismatch');
  assert.equal(calls.warns.length, 1);
});

test('refuses a reused PID born an hour later (explorer.exe)', () => {
  const { deps, calls } = harness([row(100, 1, T0 + 3_600_000, 'explorer.exe')]);
  const res = vk.verifiedKillSync(
    { targets: [{ pid: 100, birth: at(T0), exe: 'cmd.exe' }], source: 'test', selfPid: 9 },
    deps,
  );
  assert.equal(res.targets[0].why, 'birth-mismatch');
  assert.equal(calls.executed.length, 0);
});

test('refuses an exact-birth mismatch and an exe mismatch', () => {
  const { deps, calls } = harness([row(7, 1, T0, 'node.exe'), row(8, 1, T0, 'notepad.exe')]);
  const res = vk.verifiedKillSync(
    {
      targets: [
        { pid: 7, birth: at(T0 - 2000) },
        { pid: 8, birth: at(T0), exe: 'node.exe' },
      ],
      source: 'test',
      selfPid: 9,
    },
    deps,
  );
  assert.deepEqual(
    res.targets.map((t) => t.why),
    ['birth-mismatch', 'exe-mismatch'],
  );
  assert.equal(calls.executed.length, 0);
});

test('refuses everything when the table cannot be read', () => {
  const { deps, calls } = harness([], { tableFails: true });
  const res = vk.verifiedKillSync({ targets: [{ pid: 5, birth: at(T0) }], source: 'test' }, deps);
  assert.equal(res.targets[0].why, 'table-unavailable');
  assert.equal(calls.executed.length, 0);
  assert.equal(calls.audits.length, 1);
});

test('a target with no identity is refused, never killed by PID alone', () => {
  const { deps, calls } = harness([row(5, 1, T0, 'bun.exe')]);
  const res = vk.verifiedKillSync({ targets: [{ pid: 5 }], source: 'test', selfPid: 9 }, deps);
  assert.equal(res.targets[0].why, 'no-identity');
  assert.equal(calls.executed.length, 0);
});

test('protected names, the backend port owner, and the caller ancestry are refused', () => {
  const rows = [
    row(10, 1, T0, 'explorer.exe'),
    row(11, 10, T0 + 1, 'WindowsTerminal.exe'),
    row(12, 1, T0, 'bun.exe'),
    row(20, 1, T0, 'node.exe'),
    row(21, 20, T0 + 1, 'bun.exe'),
  ];
  const { deps } = harness(rows, { portOwners: [12] });
  const res = vk.verifiedKillSync(
    {
      targets: [10, 11, 12, 20].map((pid) => ({
        pid,
        birth: rows.find((r) => r.pid === pid).birth,
        exe: rows.find((r) => r.pid === pid).exe,
      })),
      source: 'test',
      selfPid: 21,
    },
    deps,
  );
  assert.deepEqual(
    res.targets.map((t) => t.why),
    ['protected-name', 'protected-name', 'protected-backend', 'protected-pid'],
  );
  assert.deepEqual(res.killed, []);
});

test('tree expansion skips a child older than its parent (reused parent PID)', () => {
  const rows = [
    row(50, 1, T0, 'cmd.exe'),
    row(51, 50, T0 + 10, 'bun.exe'),
    row(52, 51, T0 + 20, 'node.exe'),
    // 60 was started by an EARLIER process that also had PID 50.
    row(60, 50, T0 - 60_000, 'code.exe'),
  ];
  const { deps } = harness(rows);
  const res = vk.verifiedKillSync(
    {
      targets: [{ pid: 50, birth: at(T0), exe: 'cmd.exe' }],
      tree: true,
      source: 'test',
      selfPid: 9,
    },
    deps,
  );
  assert.deepEqual(res.killed.sort(), [50, 51, 52]);
  assert.equal(
    res.targets.some((t) => t.pid === 60),
    false,
  );
  assert.deepEqual(
    vk.listDescendants(rows, 50).map((d) => d.pid),
    [51, 52],
  );
});

test('the identity changing between table and kill is reported, not killed', () => {
  const { deps } = harness([row(70, 1, T0, 'bun.exe')]);
  deps.executeSync = (targets) =>
    targets.map((t) => ({ pid: t.pid, result: 'refused', why: 'identity-changed' }));
  const res = vk.verifiedKillSync(
    { targets: [{ pid: 70, birth: at(T0), exe: 'bun.exe' }], selfPid: 9 },
    deps,
  );
  assert.equal(res.targets[0].result, 'refused');
  assert.equal(res.targets[0].why, 'identity-changed');
});

test('gone targets are reported as gone', () => {
  const { deps } = harness([]);
  const res = vk.verifiedKillSync({ targets: [{ pid: 70, birth: at(T0) }], selfPid: 9 }, deps);
  assert.equal(res.targets[0].result, 'gone');
});

test('the audit entry carries the summary and pid, name and birth per target', () => {
  const { deps, calls } = harness([row(100, 1, T0, 'bun.exe')]);
  vk.verifiedKillSync(
    {
      targets: [{ pid: 100, birth: at(T0), exe: 'bun.exe' }],
      source: 'dev-cleanup',
      reason: 'stop backend',
      selfPid: 9,
    },
    deps,
  );
  const [entry] = calls.audits;
  assert.equal(entry.kind, 'self');
  assert.equal(entry.source, 'dev-cleanup');
  const { killCommand } = require('./process-table.cjs');
  assert.equal(entry.command, killCommand(calls.executed, {}));
  assert.deepEqual(entry.targets[0], {
    spec: 'target',
    pid: 100,
    name: 'bun.exe',
    birth: at(T0),
    result: 'killed',
  });
  assert.equal(entry.host.pid, process.pid);
});

test('a spent budget refuses without reading the table', () => {
  const { deps, calls } = harness([row(1, 0, T0, 'x')]);
  let read = 0;
  deps.readTableSync = () => {
    read++;
    return { rows: [], portOwners: [] };
  };
  const res = vk.verifiedKillSync(
    { targets: [{ pid: 1, birth: at(T0) }], deadlineMs: T0 },
    { ...deps, now: () => T0 + 1 },
  );
  assert.equal(read, 0);
  assert.equal(res.targets[0].why, 'budget-exceeded');
  assert.equal(calls.executed.length, 0);
});

test('async variant applies the same rules', async () => {
  const { deps } = harness([row(100, 1, T0 + 3_600_000, 'explorer.exe')]);
  const res = await vk.verifiedKill(
    { targets: [{ pid: 100, birth: at(T0), exe: 'cmd.exe' }], selfPid: 9 },
    deps,
  );
  assert.deepEqual(res.killed, []);
});

const EventEmitter = require('events');
function fakeChild(pid) {
  return Object.assign(new EventEmitter(), { pid, exitCode: null, signalCode: null });
}

test('recordSpawnIdentity keeps the exact identity read while the child runs', async () => {
  const child = fakeChild(4242);
  const id = await vk.recordSpawnIdentity(child, {
    read: async (pid) => ({ pid, birth: at(T0), exe: 'bun.exe' }),
  });
  assert.deepEqual(id, { pid: 4242, birth: at(T0), exe: 'bun.exe' });
  assert.deepEqual(vk.spawnIdentity(child), id);
  assert.deepEqual(vk.spawnIdentity(4242), id);
  assert.equal(vk.getSpawnIdentity(child).state, 'ready');
  assert.equal(vk.spawnIdentity(4243), null);
});

test('a read that finishes after the child exited is discarded (gone)', async () => {
  const child = fakeChild(4300);
  let release;
  const pending = vk.recordSpawnIdentity(child, {
    read: () => new Promise((r) => (release = r)),
  });
  child.exitCode = 0;
  child.emit('exit', 0);
  release({ pid: 4300, birth: at(T0), exe: 'bun.exe' });
  assert.equal(await pending, null);
  assert.equal(vk.getSpawnIdentity(child).state, 'gone');
  assert.equal(vk.spawnIdentity(child), null);
  const waited = await vk.awaitSpawnIdentity(child, 50);
  assert.equal(waited.why, 'child-gone-before-read');
});

test('a failed or pending read leaves no identity', async () => {
  const failed = fakeChild(4400);
  await vk.recordSpawnIdentity(failed, {
    read: async () => {
      throw new Error('ps');
    },
  });
  assert.equal(vk.getSpawnIdentity(failed).why, 'identity-read-failed');
  const slow = fakeChild(4401);
  vk.recordSpawnIdentity(slow, { read: () => new Promise(() => {}) });
  assert.equal((await vk.awaitSpawnIdentity(slow, 5)).why, 'identity-pending-timeout');
  assert.equal((await vk.awaitSpawnIdentity(fakeChild(4402), 5)).why, 'no-spawn-identity');
});

test('reads within 200 ms share one table read', async () => {
  let reads = 0;
  const readTable = async ({ pids }) => {
    reads += 1;
    return {
      rows: pids.map((pid) => ({ pid, ppid: 1, birth: at(T0), exe: 'x.exe', cmd: '' })),
      portOwners: [],
    };
  };
  // NOTE: The batching timer is unref()'d on purpose (it must not keep a real
  // process alive), so this test keeps the loop alive itself. Without it the
  // Windows CI runner ended the loop first and cancelled the rest of the file.
  const keepAlive = setInterval(() => {}, 50);
  let a;
  let b;
  try {
    [a, b] = await Promise.all([
      vk.readIdentityBatched(5001, { readTable }),
      vk.readIdentityBatched(5002, { readTable }),
    ]);
  } finally {
    clearInterval(keepAlive);
  }
  assert.equal(reads, 1);
  assert.equal(a.pid, 5001);
  assert.equal(b.pid, 5002);
});

test('redactSecrets masks tokens and keeps the rest of the command', () => {
  const out = vk.redactSecrets(
    'curl -H "Authorization: Bearer abc.def" --api-key s3cr3t https://x?token=zz && echo sk-abcdefghij',
  );
  assert.doesNotMatch(out, /abc\.def|s3cr3t|zz|abcdefghij/);
  assert.match(out, /^curl -H "Authorization: Bearer \*\*\*" --api-key \*\*\*/);
});

test('R4: quoted secret assignments are masked too', () => {
  for (const cmd of [
    "kill 42450; password='synthetic-value'",
    'kill 42450; password="synthetic-value"',
    'kill 42450; $env:TOKEN = "synthetic-value"; token = "synthetic-value"',
    'kill 42450; secret: synthetic-value',
  ]) {
    assert.doesNotMatch(vk.redactSecrets(cmd), /synthetic-value/, cmd);
    assert.match(vk.redactSecrets(cmd), /^kill 42450/);
  }
});

test('appendKillAudit writes one NDJSON line per entry and prunes old files', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kill-audit-'));
  const old = path.join(dir, 'kill-audit-20260101-1.ndjson');
  fs.writeFileSync(old, '{}\n');
  const past = (Date.now() - 20 * 86_400_000) / 1000;
  fs.utimesSync(old, past, past);
  process.env.RAPITAS_KILL_AUDIT_DIR = dir;
  try {
    const file = vk.appendKillAudit({
      ts: 'x',
      command: 'taskkill /PID 1 --token abc',
      targets: [],
    });
    vk.appendKillAudit({ ts: 'y', command: 'b', targets: [] });
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
    assert.equal(lines.length, 2);
    assert.equal(lines[0].command, 'taskkill /PID 1 --token ***');
    assert.equal(fs.existsSync(old), false);
  } finally {
    delete process.env.RAPITAS_KILL_AUDIT_DIR;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('parsers read the Windows and POSIX tables in the same birth unit', () => {
  const win = vk.decideKillTargets; // keep the export referenced
  assert.equal(typeof win, 'function');
  const table = require('./process-table.cjs');
  const w = table.parseWindowsTable(
    JSON.stringify({
      rows: [{ pid: 1, ppid: 0, birth: at(T0), exe: 'a.exe', cmd: 'a' }],
      portOwners: [3],
    }),
  );
  assert.deepEqual(w.portOwners, [3]);
  const p = table.parsePosixTable('  42     1 Fri Nov 27 20:00:00 2026 bun      bun run x\n');
  assert.equal(p.rows[0].pid, 42);
  assert.equal(p.rows[0].exe, 'bun');
  assert.equal(p.rows[0].cmd, 'bun run x');
  assert.equal(vk.ticksToMs(p.rows[0].birth), Date.parse('Fri Nov 27 20:00:00 2026'));
});

test('R3: Windows Terminal and OpenConsole are protected whatever their parent', () => {
  const rows = [
    row(40, 1, T0, 'svchost.exe'),
    row(41, 40, T0 + 1, 'WindowsTerminal.exe'),
    row(42, 40, T0 + 1, 'OpenConsole.exe'),
    row(43, 40, T0 + 1, 'conhost.exe'),
  ];
  const { deps, calls } = harness(rows);
  const res = vk.verifiedKillSync(
    {
      targets: rows.filter((r) => r.pid !== 40),
      source: 'test',
      selfPid: 9,
    },
    deps,
  );
  assert.deepEqual(
    res.targets.map((t) => [t.pid, t.why || t.result]),
    [
      [41, 'protected-name'],
      [42, 'protected-name'],
      [43, 'killed'],
    ],
  );
  assert.deepEqual(
    calls.executed.map((t) => t.pid),
    [43],
  );
});
