'use strict';
/**
 * dev-stack-behavior.test
 *
 * The modules task 1609 moved out of dev.js, run with every outside effect
 * injected: no real PID, port, .data directory or `bun run` is touched.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  createPidFiles,
  createPrismaPrepare,
  createProcessIdentity,
  createPortKillers,
  createPortFreer,
} = require('./dev-stack/index.cjs');

/** A port nothing listens on, so a missed injection still reaches no server. */
const PORT = 59999;
const own = (source, reason) => ({ source, reason });
const quiet = (t) => {
  for (const name of ['log', 'warn', 'error']) t.mock.method(console, name, () => {});
};
const tempDir = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-stack-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

function pidHarness(t, { outcome = 'killed', running = true, ours = true } = {}) {
  quiet(t);
  const dir = tempDir(t);
  const kills = [];
  const warnings = [];
  const paths = {
    agentPidDir: path.join(dir, 'agent-pids'),
    dataDir: path.join(dir, 'data'),
    backendPidFile: path.join(dir, 'data', 'backend.pid'),
    frontendPidFile: path.join(dir, 'data', 'frontend.pid'),
  };
  const api = createPidFiles({
    own,
    log: { info: () => {}, warn: (m) => warnings.push(m) },
    sleepSync: () => {},
    isRapitasOwnedProcess: () => ours,
    owner: {
      killPidFileProcess: (info, opts) => {
        kills.push({ pid: info.pid, source: opts.source });
        return outcome;
      },
      identityFields: () => ({ birth: '1', exe: 'bun.exe' }),
    },
    query: { isProcessRunning: () => running },
    ...paths,
  });
  return { api, kills, warnings, paths };
}

const put = (file, content) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
};

test('no PID files and no directories: every cleanup is a no-op', (t) => {
  const h = pidHarness(t);
  h.api.cleanupAgentPidFiles();
  h.api.cleanupPreviousBackendPidFile();
  h.api.cleanupPreviousFrontendPidFile();
  h.api.removeBackendPidFile();
  assert.deepEqual(h.kills, []);
});

test('a broken PID file is removed without killing', (t) => {
  const h = pidHarness(t);
  put(h.paths.backendPidFile, '{broken');
  put(h.paths.frontendPidFile, '');
  put(path.join(h.paths.agentPidDir, 'a.pid'), 'not json');
  h.api.cleanupPreviousBackendPidFile();
  h.api.cleanupPreviousFrontendPidFile();
  h.api.cleanupAgentPidFiles();
  assert.deepEqual(h.kills, []);
  assert.equal(fs.existsSync(h.paths.backendPidFile), false);
  assert.equal(fs.existsSync(h.paths.frontendPidFile), false);
  assert.deepEqual(fs.readdirSync(h.paths.agentPidDir), []);
});

test('a PID that is no longer ours is left alone and its file removed', (t) => {
  const h = pidHarness(t, { ours: false });
  put(h.paths.backendPidFile, JSON.stringify({ pid: 4242 }));
  h.api.cleanupPreviousBackendPidFile();
  assert.deepEqual(h.kills, []);
  assert.equal(h.warnings.length, 1);
  assert.equal(fs.existsSync(h.paths.backendPidFile), false);
});

test('a refused identity is reported, not retried', (t) => {
  const h = pidHarness(t, { outcome: 'refused' });
  put(h.paths.frontendPidFile, JSON.stringify({ pid: 4242 }));
  h.api.cleanupPreviousFrontendPidFile();
  assert.deepEqual(h.kills, [{ pid: 4242, source: 'dev:previous-frontend' }]);
  assert.match(h.warnings.join(), /could not be identified/);
});

test('a legacy agent PID file is removed; a second run does nothing', (t) => {
  const h = pidHarness(t, { outcome: 'legacy' });
  put(path.join(h.paths.agentPidDir, 'a.pid'), JSON.stringify({ pid: 7 }));
  h.api.cleanupAgentPidFiles();
  h.api.cleanupAgentPidFiles();
  assert.equal(h.kills.length, 1);
  assert.deepEqual(fs.readdirSync(h.paths.agentPidDir), []);
});

test('written PID files carry the identity read at spawn', (t) => {
  const h = pidHarness(t);
  h.api.writeBackendPidFile(11);
  h.api.writeFrontendPidFile(12);
  const backend = JSON.parse(fs.readFileSync(h.paths.backendPidFile, 'utf8'));
  assert.deepEqual([backend.pid, backend.birth, backend.exe], [11, '1', 'bun.exe']);
  assert.equal(JSON.parse(fs.readFileSync(h.paths.frontendPidFile, 'utf8')).pid, 12);
});

function prismaHarness(t, { fail = false } = {}) {
  quiet(t);
  const dir = tempDir(t);
  const backendDir = path.join(dir, 'backend');
  const dataDir = path.join(dir, 'data');
  put(path.join(backendDir, 'prisma', 'schema', 'a.prisma'), 'model A {}');
  put(path.join(backendDir, 'scripts', 'generate-sqlite-prisma-schema.cjs'), '1');
  put(path.join(backendDir, 'scripts', 'generate-sqlite-init-sql.cjs'), '2');
  put(path.join(backendDir, 'package.json'), '{}');
  const commands = [];
  const execSync = (command) => {
    commands.push(command);
    if (fail) throw new Error('EPERM');
    for (const provider of ['prisma-sqlite', 'prisma-postgres']) {
      put(path.join(backendDir, 'generated', provider, 'index.js'), 'x');
      put(path.join(backendDir, 'generated', provider, 'schema.prisma'), 'x');
    }
    put(path.join(backendDir, 'src', 'generated', 'sqlite-init-sql.ts'), 'sql');
  };
  const api = createPrismaPrepare({
    backendDir,
    dataDir,
    dbPath: path.join(dataDir, 'x.db'),
    execSync,
  });
  return { api, commands, stamp: path.join(dataDir, '.prisma-prepare-stamp'), backendDir };
}

test('a valid Prisma cache skips generation', (t) => {
  const h = prismaHarness(t);
  h.api.syncDatabaseAndGenerateClient();
  assert.deepEqual(h.commands, ['bun run db:prepare:sqlite', 'bun run db:generate']);
  h.api.syncDatabaseAndGenerateClient();
  assert.equal(h.commands.length, 2);
  fs.writeFileSync(path.join(h.backendDir, 'prisma', 'schema', 'a.prisma'), 'model B {}');
  h.api.syncDatabaseAndGenerateClient();
  assert.equal(h.commands.length, 4);
});

test('a failed generate throws and writes no stamp', (t) => {
  const h = prismaHarness(t, { fail: true });
  assert.throws(() => h.api.syncDatabaseAndGenerateClient(), /EPERM/);
  assert.equal(fs.existsSync(h.stamp), false);
});

test('a backend started after wiring is recognised as ours', (t) => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
  t.after(() => Object.defineProperty(process, 'platform', platform));
  let backend = null;
  const parents = { 900: 500, 500: 1 };
  const { isRapitasOwnedProcess } = createProcessIdentity({
    getBackend: () => backend,
    getFrontend: () => null,
    owner: {
      queryWin32Processes: (filter) => {
        const pid = Number(filter.split('=')[1]);
        return parents[pid] ? [{ Name: 'other.exe', ParentProcessId: parents[pid] }] : [];
      },
    },
  });
  assert.equal(isRapitasOwnedProcess(900), false);
  backend = { pid: 500 };
  assert.equal(isRapitasOwnedProcess(900), true);
});

test('a non-rapitas occupant is not killed and the port is reported busy', (t) => {
  quiet(t);
  const kills = [];
  const { forceKillAllOnPort } = createPortKillers({
    own,
    sleepSync: () => {},
    isRapitasOwnedProcess: () => false,
    killGhostHandleHolders: () => assert.fail('no ghost here'),
    captureGhostSocketDiagnostics: () => assert.fail('no ghost here'),
    owner: { forceKillPid: (pid) => kills.push(pid) },
    query: {
      hasListenEntry: () => true,
      getListeningPids: () => new Set([42]),
      getProcessesOnPort: () => new Set([42]),
      isProcessRunning: () => true,
    },
  });
  assert.equal(forceKillAllOnPort(PORT), false);
  assert.deepEqual(kills, []);
});

function freerHarness(t, { forceStop }) {
  quiet(t);
  const events = [];
  const { ensurePortAvailable } = createPortFreer({
    own,
    sleepSync: () => {},
    backendPort: PORT,
    forceStop,
    isAgentExecutionActive: async () => true,
    markPreserveRunningServers: () => events.push('preserve'),
    isRapitasOwnedProcess: () => false,
    killZombieSocketOwners: () => events.push('zombie'),
    forceKillAllOnPort: () => events.push('force-kill'),
    killGhostHandleHolders: () => events.push('ghost'),
    captureGhostSocketDiagnostics: () => events.push('diagnostics'),
    owner: { forceKillPid: () => events.push('kill'), queryWin32Processes: () => [] },
    query: {
      hasListenEntry: () => true,
      getListeningPids: () => new Set(),
      getProcessesOnPort: () => new Set(),
      tryGracefulShutdownViaHttp: async () => (events.push('shutdown'), true),
      waitForPortRelease: async () => {},
    },
  });
  return { ensurePortAvailable, events };
}

test('an active agent without --force: preserve, exit 1, no shutdown request', async (t) => {
  const h = freerHarness(t, { forceStop: false });
  t.mock.method(process, 'exit', (code) => {
    h.events.push(`exit ${code}`);
    throw new Error('exited');
  });
  await assert.rejects(h.ensurePortAvailable(PORT), /exited/);
  assert.deepEqual(h.events, ['preserve', 'exit 1']);
});

test('--force stops through the shutdown API despite an active agent', async (t) => {
  const h = freerHarness(t, { forceStop: true });
  assert.equal(await h.ensurePortAvailable(PORT), PORT);
  assert.deepEqual(h.events, ['shutdown']);
});
