/**
 * table/read.test
 *
 * Task 1637: a failed table read carries what went wrong (signal, status,
 * stderr, output length, stage) on the thrown error. No real process is run.
 */
'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const table = require('../process-table.cjs');

function readWith(result, run) {
  const original = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
  table.bindChildProcess({ spawnSync: () => result });
  try {
    return run(() => table.readTableSync({ timeoutMs: 1000 }));
  } finally {
    table.bindChildProcess(null);
    Object.defineProperty(process, 'platform', original);
  }
}

function errorFrom(result) {
  return readWith(result, (read) => {
    try {
      read();
    } catch (err) {
      return err;
    }
    assert.fail('the read should have thrown');
  });
}

test('a timeout keeps the spawn error and adds signal, status and stderr', () => {
  const spawnError = Object.assign(new Error('spawnSync powershell.exe ETIMEDOUT'), {
    code: 'ETIMEDOUT',
  });
  const err = errorFrom({
    error: spawnError,
    signal: 'SIGTERM',
    status: null,
    stderr: 'partial',
    stdout: '{"rows":',
  });
  assert.equal(err, spawnError);
  assert.equal(err.code, 'ETIMEDOUT');
  assert.equal(err.signal, 'SIGTERM');
  assert.equal(err.status, null);
  assert.equal(err.stderr, 'partial');
  assert.equal(err.stdoutLength, 8);
  assert.equal(err.tableFailureKind, 'spawn');
});

test('a spawn failure without any output still carries every attribute', () => {
  const err = errorFrom({ error: Object.assign(new Error('ENOENT'), { code: 'ENOENT' }) });
  assert.equal(err.signal, null);
  assert.equal(err.status, null);
  assert.equal(err.stderr, '');
  assert.equal(err.stdoutLength, 0);
});

test('a non-zero exit carries status and stderr with the same message as before', () => {
  const err = errorFrom({ status: 1, signal: null, stderr: ' CIM failed \n', stdout: '' });
  assert.equal(err.message, 'process table failed: CIM failed');
  assert.equal(err.status, 1);
  assert.equal(err.signal, null);
  assert.equal(err.stderr, ' CIM failed \n');
  assert.equal(err.stdoutLength, 0);
  assert.equal(err.tableFailureKind, 'exit');
});

test('unparseable output records its length', () => {
  const err = errorFrom({ status: 0, signal: null, stderr: 'warn', stdout: '{"rows":[' });
  assert.equal(err.tableFailureKind, 'parse');
  assert.equal(err.stdoutLength, 9);
  assert.equal(err.status, 0);
  assert.equal(err.stderr, 'warn');
});

test('a successful read returns the rows unchanged', () => {
  const stdout = JSON.stringify({
    rows: [{ pid: 7, ppid: 1, birth: '10', exe: 'node.exe', cmd: 'node a' }],
    portOwners: [],
    portOwnersKnown: false,
  });
  const result = readWith({ status: 0, stdout, stderr: '' }, (read) => read());
  assert.deepEqual(result.rows, [{ pid: 7, ppid: 1, birth: '10', exe: 'node.exe', cmd: 'node a' }]);
});
