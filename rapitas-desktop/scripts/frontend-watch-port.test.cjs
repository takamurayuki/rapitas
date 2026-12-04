'use strict';
/**
 * frontend-watch-port.test
 *
 * Pins how dev.js watches the frontend port: a TCP connect instead of
 * `netstat | findstr`, which started four processes every 30 seconds around the
 * clock (task 1580), and that stop/start paths keep their synchronous check.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const {
  probePortListening,
  createLivenessTick,
  waitMinimumDown,
  holdFrontendDown,
  MIN_FRONTEND_DOWN_MS,
} = require('./frontend-watch/index.cjs');
const { LIVENESS_DEFAULTS } = require('./frontend-liveness.cjs');

const read = (...parts) => fs.readFileSync(path.join(__dirname, ...parts), 'utf8');
const devSource = read('dev.js');

/** Source of one top-level function in dev.js, so comments elsewhere cannot match. */
const functionSource = (name) => {
  const start = devSource.search(new RegExp(String.raw`^(async )?function ${name}\(`, 'm'));
  assert.ok(start >= 0, `${name} not found in dev.js`);
  const end = devSource.indexOf('\n}', start);
  return devSource.slice(start, end + 2);
};

/**
 * Source of one function inside a dev-stack factory (task 1656 moved the
 * frontend there): from its indented header to the brace at the same indent.
 */
const moduleFunctionSource = (file, name) => {
  const src = read('dev-stack', file).replace(/\r\n/g, '\n');
  const header = src.match(new RegExp(String.raw`^( *)(async )?function ${name}\(`, 'm'));
  assert.ok(header, `${name} not found in ${file}`);
  const end = src.indexOf(`\n${header[1]}}`, header.index);
  assert.ok(end > header.index, `${name} has no closing brace in ${file}`);
  return src.slice(header.index, end + header[1].length + 2);
};

const listen = () =>
  new Promise((resolve) => {
    const server = net.createServer((socket) => socket.destroy());
    server.listen(0, '127.0.0.1', () => resolve(server));
  });

test('a bound port reads as listening, and stops once it is closed', async () => {
  const server = await listen();
  const { port } = server.address();
  assert.equal(await probePortListening(port), true);
  await new Promise((resolve) => server.close(resolve));
  assert.equal(await probePortListening(port), false);
});

// What the old check cost every 30 s was processes (cmd, netstat, findstr x2).
test('probing a port calls nothing in child_process', async (t) => {
  const childProcess = require('node:child_process');
  const mocks = ['exec', 'execSync', 'execFile', 'execFileSync', 'spawn', 'spawnSync', 'fork'].map(
    (name) => t.mock.method(childProcess, name),
  );
  const server = await listen();
  const { port } = server.address();
  await probePortListening(port);
  await new Promise((resolve) => server.close(resolve));
  await probePortListening(port);
  const launched = mocks.reduce((sum, m) => sum + m.mock.callCount(), 0);
  assert.equal(launched, 0);
});

test('a connect that never answers reads as not listening and is destroyed', async () => {
  const socket = new EventEmitter();
  let destroyed = 0;
  socket.destroy = () => {
    destroyed += 1;
  };
  assert.equal(await probePortListening(3000, { timeoutMs: 20, connect: () => socket }), false);
  assert.equal(destroyed, 1);
});

test('a connect that throws reads as not listening', async () => {
  const connect = () => {
    throw new RangeError('bad port');
  };
  assert.equal(await probePortListening(-1, { connect }), false);
});

test('the probe starts no process', () => {
  assert.doesNotMatch(
    read('frontend-watch', 'port-probe.cjs'),
    /require\(['"](node:)?child_process/,
  );
});

/** A tick whose probe is resolved by hand, to place events inside the await. */
const harness = (over = {}) => {
  const world = { busy: false, child: {}, startedAt: 0, exited: false, ...over };
  const probes = [];
  const actions = [];
  const tick = createLivenessTick({
    cfg: LIVENESS_DEFAULTS,
    now: () => LIVENESS_DEFAULTS.graceMs + 1,
    observe: () => ({ ...world }),
    probe: () => new Promise((resolve) => probes.push(resolve)),
    act: (decision) => actions.push(decision.action),
  });
  const run = async (listening) => {
    const done = tick();
    probes.at(-1)(listening);
    await done;
  };
  return { world, probes, actions, tick, run };
};

test('the probe result drives the liveness decision', async () => {
  const h = harness();
  await h.run(false);
  await h.run(false);
  assert.deepEqual(h.actions, ['none', 'restart']);
});

test('a listening port never restarts', async () => {
  const h = harness();
  await h.run(true);
  await h.run(true);
  assert.deepEqual(h.actions, ['none', 'none']);
});

test('does not probe while busy', async () => {
  const h = harness({ busy: true });
  await h.tick();
  assert.equal(h.probes.length, 0);
  assert.deepEqual(h.actions, ['none']);
});

test('a tick still waiting is not run again beside itself', async () => {
  const h = harness();
  const first = h.tick();
  await h.tick();
  assert.equal(h.probes.length, 1);
  h.probes[0](true);
  await first;
});

for (const [what, change] of [
  ['a restart or cleanup began', (w) => (w.busy = true)],
  ['the frontend child was replaced', (w) => (w.child = {})],
  ['the child exited', (w) => (w.exited = true)],
]) {
  test(`discards the observation when ${what} during the probe`, async () => {
    const h = harness({ exited: false });
    await h.run(false);
    const pending = h.tick();
    change(h.world);
    h.probes.at(-1)(false);
    await pending;
    assert.deepEqual(h.actions, ['none']);
  });
}

test('a failing probe does not wedge later ticks', async () => {
  let calls = 0;
  const tick = createLivenessTick({
    cfg: LIVENESS_DEFAULTS,
    observe: () => ({ busy: false, child: null, startedAt: 0, exited: false }),
    probe: async () => {
      calls += 1;
      throw new Error('boom');
    },
    act: () => {},
  });
  await assert.rejects(tick(), /boom/);
  await assert.rejects(tick(), /boom/);
  assert.equal(calls, 2);
});

test('waits only for what is left of the minimum down time', async () => {
  const slept = [];
  const sleep = async (ms) => slept.push(ms);
  await waitMinimumDown(1000, { now: () => 4000, sleep });
  await waitMinimumDown(1000, { now: () => 1000 + MIN_FRONTEND_DOWN_MS, sleep });
  await waitMinimumDown(1000, { now: () => 999_999, sleep });
  assert.deepEqual(slept, [MIN_FRONTEND_DOWN_MS - 3000]);
});

// The desktop watcher (Rust) reloads the window only after it has confirmed the
// server gone, and it now probes slowly while the server is up. A recycle that
// is shorter than that confirmation would leave the window on an error page.
test('a recycle stays down long enough for the desktop watcher to see it', () => {
  const rust = read('..', 'src-tauri', 'src', 'dev_server_wait.rs');
  const millis = (name) => {
    const found = rust.match(
      new RegExp(String.raw`const ${name}: Duration = Duration::from_(millis|secs)\((\d+)\)`),
    );
    assert.ok(found, `${name} not found in dev_server_wait.rs`);
    return Number(found[2]) * (found[1] === 'secs' ? 1000 : 1);
  };
  const probes = Number(rust.match(/const DOWN_PROBES_TO_CONFIRM: u8 = (\d+)/)[1]);
  const worst =
    millis('STABLE_PROBE_INTERVAL') +
    millis('PROBE_TIMEOUT') +
    (probes - 1) * (millis('PROBE_INTERVAL') + millis('PROBE_TIMEOUT'));
  assert.ok(MIN_FRONTEND_DOWN_MS >= worst, `${MIN_FRONTEND_DOWN_MS} < ${worst}`);
});

// dev.js is not importable in a test (it starts the stack on load), so the
// wiring is held by its source.
test('dev.js isPortListening is a TCP probe with no netstat, cmd or findstr', () => {
  const src = functionSource('isPortListening');
  assert.match(src, /probePortListening\(port\)/);
  assert.doesNotMatch(src, /netstat|findstr|execSync|execFile|spawn/);
});

test('the liveness check runs on the TCP probe dev.js hands over', () => {
  const src = moduleFunctionSource('frontend/liveness.cjs', 'startFrontendLiveness');
  assert.match(src, /createLivenessTick\(/);
  assert.match(src, /isPortListening\(state\.actualFrontendPort\)/);
  assert.match(read('dev-stack', 'frontend', 'liveness.cjs'), /const \{[^}]*\bisPortListening\b/);
  assert.match(devSource, /createFrontendControl\(\{[^}]*\bisPortListening,/);
  assert.doesNotMatch(src, /hasListenEntry|netstat/);
});

test('every other caller keeps the synchronous check', () => {
  // A Promise handed to a synchronous caller is always truthy.
  assert.match(read('dev-stack', 'port-kill.cjs'), /isPortListening: hasListenEntry,/);
  const modules = fs
    .readdirSync(path.join(__dirname, 'dev-stack'), { recursive: true })
    .filter((file) => file.endsWith('.cjs'));
  const all = [devSource, ...modules.map((file) => read('dev-stack', file))].join('\n');
  const calls = all.match(/(?<!function )\bisPortListening\(/g) || [];
  assert.equal(calls.length, 1, 'only the liveness check may call the async probe');
});

/** A hold whose sleep is released by hand, to change the world while it waits. */
const heldRestart = () => {
  const world = { aborted: false };
  let release;
  const result = holdFrontendDown(1000, () => world.aborted, {
    now: () => 1000,
    sleep: () => new Promise((resolve) => (release = resolve)),
  });
  return { world, release: () => release(), result };
};

test('a cleanup that begins during the hold stops the frontend from starting', async () => {
  const held = heldRestart();
  held.world.aborted = true;
  held.release();
  assert.equal(await held.result, false);
});

test('an undisturbed hold lets the frontend start', async () => {
  const held = heldRestart();
  held.release();
  assert.equal(await held.result, true);
});

test('the abort condition is read even when nothing is left to wait', async () => {
  const deps = { now: () => 999_999, sleep: async () => assert.fail('nothing to wait for') };
  assert.equal(await holdFrontendDown(1000, () => true, deps), false);
});

test('the restart holds the frontend down before starting it again, unless it is stopping', () => {
  const src = moduleFunctionSource('frontend/process.cjs', 'restartFrontend');
  // Read at the end of the hold, through the getters: a copy would miss a
  // cleanup or a failed dependency sync that began while it waited.
  assert.match(
    src,
    /const aborted = \(\) => state\.isCleaningUp \|\| state\.dependencySyncBlocked;/,
  );
  const guard = src.search(/if \(!\(await holdFrontendDown\(killedAt, aborted\)\)\) return;/);
  const start = src.indexOf('startFrontendProcess();');
  assert.ok(guard >= 0 && guard < start, `${guard} ${start}`);
});
