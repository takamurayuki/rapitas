/**
 * dev-owner wiring tests
 *
 * Task 1575's source checks, moved out of dev-owner.test.cjs (task 1656): the
 * servers dev.js starts carry its owner token, the frontend's identity is read
 * at spawn, and every stop of our own backend goes through the allow-listed
 * sources with the policy dev.js hands over. dev.js cannot be loaded in a test
 * (it starts the stack), so these read the sources.
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const source = (file) => fs.readFileSync(path.join(__dirname, file), 'utf8');

test('the backend start passes the owner token, so the exit-75 restart inherits it', () => {
  const src = source('dev.js');
  const [, start] = source('dev-stack/backend/start.cjs').split('function startBackend(');
  assert.match(start, /env: devOwner\.buildOwnedEnv\([\s\S]*ownerToken\(\),\s*\)/);
  assert.match(start, /devOwner\.recordSpawnIdentitySync\(state\.backend\)/);
  // restartBackendInner starts the backend through startBackend again.
  const restart = source('dev-stack/backend/restart.cjs').split('function restartBackendInner(')[1];
  assert.match(restart.slice(0, 6000), /startBackend\(/);
  // The frontend gets the same token (dev-stack/frontend/process.cjs since task 1656).
  const proc = source('dev-stack/frontend/process.cjs');
  const front = proc.slice(proc.indexOf('function startFrontendProcess('));
  assert.match(
    front.slice(0, 4000),
    /env: devOwner\.buildOwnedEnv\(\s*\{[\s\S]*?\},\s*ownerToken\(\),?\s*\)/,
  );
  assert.match(src, /createFrontendControl\(\{[^}]*\bownerToken,/);
  // The token is cached once per dev.js run: a restart hands over the same owner.
  assert.match(
    src,
    /if \(cachedOwnerToken === undefined\) cachedOwnerToken = devOwner\.resolveOwnerToken\(\);/,
  );
});

test('the frontend PID file carries the identity read at spawn', () => {
  const proc = source('dev-stack/frontend/process.cjs');
  assert.doesNotMatch(
    source('dev.js') + proc + source('dev-stack/pid-files.cjs'),
    /spawnedAtMs: Date\.now\(\)/,
  );
  assert.match(proc, /devOwner\.recordSpawnIdentitySync\(state\.frontend\)/);
});

test('restart, cleanup and port freeing go through the allow-listed sources', () => {
  for (const [file, id] of [
    ...['port-kill', 'port-free', 'pid-files'].map((n) => [`dev-stack/${n}.cjs`, 'dev-port-free']),
    ...['stray-bun', 'stray-helpers'].map((n) => [`dev-stack/${n}.cjs`, 'dev-restart-backend']),
    ['dev-stack/lifecycle/shutdown.cjs', 'dev-cleanup'],
  ])
    assert.ok(source(file).includes(`own('${id}'`), `${file} has no own('${id}', ...) call`);
  const src = source('dev.js');
  // The modules cannot ask for it themselves: dev.js hands `own` to each.
  const factories = ['StrayHelperKillers', 'PortKillers', 'PortFreer', 'PidFiles'];
  for (const f of [...factories, 'StrayBunKillers', 'Shutdown'])
    assert.match(src, new RegExp(String.raw`create${f}\(\{\s*own\b`));
  assert.match(
    src,
    /const own = \(source, reason, extra\) => \(\{ source, backendPolicy: OWN_BACKEND/,
  );
  assert.match(src, /const OWN_BACKEND = devOwner\.ALLOW_OWN_BACKEND;/);
  const stop = source('dev-stack/backend/stop.cjs');
  assert.match(stop, /killProcessTree\(state\.backend, 'dev-restart-backend', ownBackendPolicy\)/);
  const shutdown = source('dev-stack/lifecycle/shutdown.cjs');
  assert.match(shutdown, /killProcessTree\(state\.backend, 'dev-cleanup', ownBackendPolicy\)/);
});

// The backend control is handed the same policy, so a file-wide match would
// still pass with the cleanup's argument gone. Check this one call.
test('dev.js hands the exit cleanup its backend-stop policy', () => {
  const src = source('dev.js').replace(/\r\n/g, '\n');
  const call = src.match(/createShutdown\(\{([\s\S]*?)\n\}\);/);
  assert.ok(call, 'createShutdown({...}); not found in dev.js');
  assert.match(call[1], /\n {2}ownBackendPolicy: OWN_BACKEND,/);
  assert.match(call[1], /^\s*own,/);
});
