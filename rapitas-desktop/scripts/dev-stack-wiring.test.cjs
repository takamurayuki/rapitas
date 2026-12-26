'use strict';
/**
 * dev-stack-wiring.test
 *
 * Task 1609 moved dev.js's leaf concerns (ports, stops, ghost sockets, PID
 * files, Prisma) into dev-stack/; task 1655 moved the backend lifecycle into
 * dev-stack/backend/; task 1656 moved the frontend into dev-stack/frontend/ and
 * the file watcher and exit cleanup into dev-stack/lifecycle/. dev.js cannot be loaded in a test (it starts the stack),
 * so its wiring is held by its source.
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
  'sanitize-log',
  'backend/index',
  'backend/notify',
  'backend/start',
  'backend/crash-recovery',
  'backend/stop',
  'backend/dependency-sync',
  'backend/restart',
  'backend/skip-pull-marker',
  'frontend/index',
  'frontend/next-cache',
  'frontend/process',
  'frontend/watchdog',
  'frontend/liveness',
  'lifecycle/index',
  'lifecycle/file-watcher',
  'lifecycle/shutdown',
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
  'createBackendControl',
  'createFrontendControl',
  'createFileWatcher',
  'createShutdown',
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
  'startBackend',
  'stopBackendCompletely',
  'runDependencySync',
  'restartBackend',
  'hotRestartBackend',
  'startFrontendProcess',
  'restartFrontend',
  'maybeClearStaleNextCache',
  'frontendNextCacheIsStale',
  'startFrontendWatchdog',
  'startFrontendLiveness',
  'startFileWatcher',
  'cleanupSync',
];

/** Every module under dev-stack/, '/'-separated and relative to it. */
const stackFiles = () =>
  fs
    .readdirSync(STACK_DIR, { recursive: true })
    .map((file) => file.replace(/\\/g, '/'))
    .filter((file) => file.endsWith('.cjs') && !file.endsWith('.test.cjs'))
    .sort();

const read = (...parts) => fs.readFileSync(path.join(__dirname, ...parts), 'utf8');

test('every dev-stack module stays within 300 lines', () => {
  const files = stackFiles();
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
  for (const file of stackFiles()) {
    assert.doesNotMatch(read('dev-stack', file), /allow-verified-own-backend|ALLOW_OWN_BACKEND/);
  }
});

// dev.js is never loaded by a test, so a dependency it forgets to hand over
// would only fail on a real start, crash or restart.
test('dev.js hands the backend control everything it needs', () => {
  const src = read('dev.js').replace(/\r\n/g, '\n');
  const call = src.match(/createBackendControl\(\{([\s\S]*?)\n\}\);/)[1];
  const passed = call.split('\n').map((line) => line.trim().split(/[:,]/)[0]);
  const required = [
    ...['state', 'log', 'devSessionLog', 'useWatch', 'repoRoot', 'backendDir'],
    ...['dataDir', 'dbPath', 'ownBackendPolicy', 'ownerToken', 'killProcessTree'],
    ...['sleepSync', 'pullLatestOnLaunch', 'restartFrontend', 'frontendNextCacheIsStale'],
    ...['kickTauriRebuild', 'hasListenEntry', 'getListeningPids', 'forceKillAllOnPort'],
    ...['waitForPortRelease', 'writeBackendPidFile', 'removeBackendPidFile'],
    ...['killStrayBunProcesses', 'killStrayPlaywrightWorkers', 'killStrayBackendHelpers'],
    'syncDatabaseAndGenerateClient',
  ];
  assert.deepEqual(
    required.filter((name) => !passed.includes(name)),
    [],
  );
  assert.match(call, /state: backendState,/);
  assert.match(call, /ownBackendPolicy: OWN_BACKEND,/);
  // The accessors reach dev.js's own variables, not copies.
  const written = ['backend', 'isBackendRestarting', 'isHotRestarting'];
  written.push('lastRestartCompletedAt', 'dependencySyncBlocked');
  for (const name of written) {
    assert.match(src, new RegExp(String.raw`set ${name}\(value\) \{\s*${name} = value;`));
  }
  const readOnly = ['isCleaningUp', 'frontend', 'actualBackendPort', 'actualFrontendPort'];
  for (const name of [...written, ...readOnly]) {
    assert.match(src, new RegExp(String.raw`get ${name}\(\) \{\s*return ${name};`));
  }
});

test('the moved backend state and helpers are gone from dev.js', () => {
  assert.doesNotMatch(
    read('dev.js'),
    /crashTimestamps|backendStartRetryTimer|frontendStoppedForDeps|RESTART_EXIT_CODE|showBalloon|waitForProcessExit/,
  );
});

// createBackendControl takes restartFrontend when built, the file watcher takes
// the backend restarts, and the cleanup takes the monitors and watchers to stop.
test('dev.js builds the frontend, backend, watcher and cleanup in that order', () => {
  const src = read('dev.js');
  const at = ['createFrontendControl(', 'createBackendControl(', 'createFileWatcher(']
    .concat('createShutdown(')
    .map((call) => src.indexOf(call));
  assert.deepEqual(
    at.slice(1).map((pos, i) => pos > at[i]),
    [true, true, true],
    String(at),
  );
  const handlers = src.indexOf("process.on('exit'");
  assert.ok(at.every((pos) => pos >= 0) && at[3] < handlers, 'cleanupSync is built too late');
  for (const name of ['isCleaningUp', 'preserveRunningServers']) {
    assert.ok(src.indexOf(`let ${name} = false;`) < at[0], `${name} is declared too late`);
  }
});

test('stackState writes frontend and isCleaningUp to dev.js, reads the rest live', () => {
  const src = read('dev.js').replace(/\r\n/g, '\n');
  const block = src.match(/const stackState = \{([\s\S]*?)\n\};/)[1];
  for (const name of ['frontend', 'isCleaningUp']) {
    assert.match(block, new RegExp(String.raw`set ${name}\(value\) \{\s*${name} = value;`));
  }
  assert.equal((block.match(/\bset /g) || []).length, 2);
  const readLive = ['frontend', 'isCleaningUp', 'preserveRunningServers', 'dependencySyncBlocked'];
  readLive.push('backend', 'actualBackendPort', 'actualFrontendPort');
  for (const name of readLive) {
    assert.match(block, new RegExp(String.raw`get ${name}\(\) \{\s*return ${name};`));
  }
  assert.match(src, /createFrontendControl\(\{\s*state: stackState,/);
  assert.match(src, /createShutdown\(\{[^}]*state: stackState,/);
  assert.match(src, /createFileWatcher\(\{\s*state: backendState,/);
});

test('the moved frontend, watcher and cleanup state is gone from dev.js', () => {
  assert.doesNotMatch(
    read('dev.js'),
    /frontendBreachCount|frontendStartedAt|isFrontendRestarting|frontendExited|frontendWatchdogTimer|frontendLivenessTimer|NEXT_BUILD_REF_FILE|fileWatchers|function cleanupSyncSteps/,
  );
});
