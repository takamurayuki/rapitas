/**
 * process-kill/table/reader-child
 *
 * Starts the long-lived reader's PowerShell process and holds it to or releases
 * it from the event loop. Not responsible for requests, timeouts or restarts
 * (persistent-reader.cjs).
 */
'use strict';

const os = require('os');
const { childProcess } = require('./child-process.cjs');
const { READER_ARGS } = require('./reader-script.cjs');

/**
 * Start a reader process owned by `ownerPid`; it exits when stdin closes or
 * the owner exits.
 *
 * @param {number} ownerPid - Owner process / 持ち主の PID
 * @returns {import('child_process').ChildProcess} Reader / 読み取り役
 */
function spawnReaderChild(ownerPid) {
  const child = childProcess.spawn('powershell.exe', READER_ARGS, {
    stdio: ['pipe', 'pipe', 'ignore'],
    windowsHide: true,
    cwd: os.tmpdir(),
  });
  // NOTE: Matches the one-shot cpu read, which ran at BELOW_NORMAL (libuv maps 10 to it).
  if (process.platform === 'win32' && child.pid) {
    try {
      os.setPriority(child.pid, 10);
    } catch {}
  }
  child.stdin.on('error', () => {});
  child.stdin.write(JSON.stringify({ owner: ownerPid }) + '\n');
  return child;
}

/**
 * Keep the event loop alive for the reader only while a request is pending.
 *
 * @param {import('child_process').ChildProcess} child - Reader / 読み取り役
 * @param {boolean} on - ref when true, unref otherwise / 保持するか
 */
function setRef(child, on) {
  const m = on ? 'ref' : 'unref';
  for (const h of [child, child.stdout, child.stdin]) if (h && typeof h[m] === 'function') h[m]();
}

module.exports = { spawnReaderChild, setRef };
