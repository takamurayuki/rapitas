'use strict';
/**
 * backend/stop.test
 *
 * Checks that stopBackendCompletely never prints CR, LF or ESC that came from
 * an external value (error message/code, HTTP status code).
 */
const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const { createStop } = require('./stop.cjs');

const EVIL = 'x\r\nFAKE LOG\x1b[31m';

/** Runs one stop with a fake http and returns the captured console output. */
async function runStop(makeRequest, overrides = {}) {
  const state = {
    backend: { killed: false, exitCode: null, on: (_e, cb) => cb() },
    actualBackendPort: overrides.port ?? 3001,
  };
  const http = {
    request(_opts, onRes) {
      const req = new EventEmitter();
      req.end = () => makeRequest(req, onRes);
      req.destroy = () => {};
      return req;
    },
  };
  const stop = createStop({
    state,
    ownBackendPolicy: {},
    killProcessTree: () => {},
    sleepSync: () => {},
    waitForPortRelease: async () => {},
    forceKillAllOnPort: () => true,
    removeBackendPidFile: () => {},
    cancelStartRetry: () => {},
    http,
    ...overrides,
  });
  const lines = [];
  const original = console.log;
  console.log = (...args) => lines.push(args.join(' '));
  try {
    await stop.stopBackendCompletely(false);
  } finally {
    console.log = original;
  }
  return lines.join('\n');
}

/** Output may contain "\n" only as the join separator between whole lines. */
function assertNoInjected(output) {
  assert.ok(!output.includes('\r'), 'CR leaked');
  assert.ok(!output.includes('\x1b'), 'ESC leaked');
  assert.ok(!output.split('\n').some((l) => l.startsWith('FAKE LOG')), 'LF leaked');
}

test('stopBackendCompletely sanitizes err.message', async () => {
  const out = await runStop((req) => req.emit('error', new Error(EVIL)));
  assertNoInjected(out);
  assert.ok(out.includes('x??FAKE LOG?[31m'));
});

test('stopBackendCompletely sanitizes err.code', async () => {
  const out = await runStop((req) => {
    const err = new Error('m');
    err.code = EVIL;
    req.emit('error', err);
  });
  assertNoInjected(out);
  assert.ok(out.includes('x??FAKE LOG?[31m'));
});

test('stopBackendCompletely sanitizes statusCode', async () => {
  const out = await runStop((_req, onRes) => {
    const res = new EventEmitter();
    res.statusCode = EVIL;
    onRes(res);
    res.emit('end');
  });
  assertNoInjected(out);
  assert.ok(out.includes('Shutdown API response: x??FAKE LOG?[31m'));
});

test('stopBackendCompletely logs numeric statusCode', async () => {
  const out = await runStop((_req, onRes) => {
    const res = new EventEmitter();
    res.statusCode = 200;
    onRes(res);
    res.emit('end');
  });
  assert.ok(out.includes('Shutdown API response: 200'));
});

test('stopBackendCompletely force-stops with a fixed message on HTTP timeout', async () => {
  let killed = 0;
  const out = await runStop((req) => req.emit('timeout'), { killProcessTree: () => (killed += 1) });
  assert.strictEqual(killed, 1);
  assert.ok(out.includes('Backend force-stopped.'));
  assertNoInjected(out);
});

test('stopBackendCompletely sanitizes the port in release-failure logs', async () => {
  for (const released of [true, false]) {
    const out = await runStop(
      (_req, onRes) => {
        const res = new EventEmitter();
        res.statusCode = 200;
        onRes(res);
        res.emit('end');
      },
      {
        port: 'p\r\nFAKE\x1b',
        waitForPortRelease: async () => {
          throw new Error('busy');
        },
        forceKillAllOnPort: () => released,
      },
    );
    assertNoInjected(out);
    assert.ok(out.includes('Port p??FAKE? not yet released'));
  }
});
