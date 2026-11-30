'use strict';
/**
 * dev-stack-wiring.test
 *
 * Task 1609 moved dev.js's leaf concerns (ports, stops, ghost sockets, PID
 * files, Prisma) into dev-stack/. dev.js cannot be loaded in a test (it starts
 * the stack), so its wiring is held by its source.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const STACK_DIR = path.join(__dirname, 'dev-stack');
const MODULES = [
  'index',
  'port-query',
  'process-identity',
  'stray-helpers',
  'stray-bun',
  'ghost-socket',
  'port-kill',
  'port-free',
  'pid-files',
  'prisma-prepare',
];
const FACTORIES = [
  'createProcessIdentity',
  'createStrayHelperKillers',
  'createGhostSocket',
  'createPortKillers',
  'createPortFreer',
  'createPidFiles',
  'createStrayBunKillers',
  'createPrismaPrepare',
];
/** Functions that left dev.js and that dev.js still calls. */
const MOVED = [
  'hasListenEntry',
  'getListeningPids',
  'isProcessRunning',
  'waitForPortRelease',
  'waitForBackendReady',
  'tryGracefulShutdownSync',
  'killZombieSocketOwners',
  'forceKillAllOnPort',
  'ensurePortAvailable',
  'captureGhostSocketDiagnostics',
  'killStrayBunProcesses',
  'killStrayPlaywrightWorkers',
  'killStrayBackendHelpers',
  'cleanupAgentPidFiles',
  'writeBackendPidFile',
  'removeBackendPidFile',
  'cleanupPreviousBackendPidFile',
  'writeFrontendPidFile',
  'removeFrontendPidFile',
  'cleanupPreviousFrontendPidFile',
  'syncDatabaseAndGenerateClient',
];

const read = (...parts) => fs.readFileSync(path.join(__dirname, ...parts), 'utf8');

test('every dev-stack module stays within 300 lines', () => {
  const files = fs.readdirSync(STACK_DIR).sort();
  assert.deepEqual(files, MODULES.map((name) => `${name}.cjs`).sort());
  for (const file of files) {
    const lines = read('dev-stack', file).split('\n').length - 1;
    assert.ok(lines <= 300, `${file}: ${lines} lines`);
  }
});

test('loading a dev-stack module starts no process and writes nothing', (t) => {
  const childProcess = require('node:child_process');
  const mocks = [
    ...['exec', 'execSync', 'execFile', 'execFileSync', 'spawn', 'spawnSync', 'fork'].map((name) =>
      t.mock.method(childProcess, name),
    ),
    ...['writeFileSync', 'appendFileSync', 'mkdirSync', 'unlinkSync', 'rmSync'].map((name) =>
      t.mock.method(fs, name),
    ),
  ];
  for (const name of MODULES) {
    const file = path.join(STACK_DIR, `${name}.cjs`);
    delete require.cache[file];
    require(file);
  }
  assert.equal(
    mocks.reduce((sum, m) => sum + m.mock.callCount(), 0),
    0,
  );
});

// A destructured const is not hoisted, and a factory reads these values when built.
test('dev.js builds each factory once, after the values it reads exist', () => {
  const src = read('dev.js');
  for (const factory of FACTORIES) {
    const calls = src.split(`${factory}(`).length - 1;
    assert.equal(calls, 1, `${factory} is built ${calls} times`);
    const at = src.indexOf(`${factory}(`);
    for (const needed of ['const own = ', 'const forceStop =', 'let backend = null;']) {
      const defined = src.indexOf(needed);
      assert.ok(defined >= 0 && defined < at, `${factory} is built before ${needed}`);
    }
    assert.ok(at < src.indexOf('async function main()'), `${factory} is built too late`);
  }
});

test('every moved function dev.js calls is destructured, none is redefined', () => {
  const src = read('dev.js');
  const bindings = [...src.matchAll(/const \{([^}]*)\} =\s*(create\w+\(|devStack\b)/g)]
    .map((m) => m[1])
    .join(',')
    .split(',')
    .map((name) => name.trim());
  for (const name of MOVED) {
    assert.ok(bindings.includes(name), `${name} is not bound from dev-stack`);
    assert.doesNotMatch(src, new RegExp(String.raw`function ${name}\(`));
  }
});

test('getBackend and getFrontend hand over the live handles, not a copy', () => {
  const src = read('dev.js');
  assert.match(src, /getBackend = \(\) => backend;/);
  assert.match(src, /getFrontend = \(\) => frontend;/);
  assert.match(src, /markPreserveRunningServers: \(\) => \{\s*preserveRunningServers = true;\s*\}/);
});

// Who may stop our own backend stays dev.js's decision (kill-path-coverage).
test('no dev-stack module names the backend-stop policy', () => {
  for (const file of fs.readdirSync(STACK_DIR)) {
    assert.doesNotMatch(read('dev-stack', file), /allow-verified-own-backend|ALLOW_OWN_BACKEND/);
  }
});
