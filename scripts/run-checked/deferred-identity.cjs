/**
 * deferred-identity
 *
 * Decides WHEN run-checked reads the identity of the command it spawned: only
 * once the command has kept running for a while. Not responsible for the read
 * itself (process-kill/spawn-registry.cjs) or for the stop.
 *
 * Why deferred: the read launches a PowerShell (about 0.5 s of CPU plus a WMI
 * query). It was started for every command, but the identity is used only when
 * a command must be stopped. Measured 2026-12-20: 23 of 32 PowerShell launches
 * in 40 s came from here, while most commands ended in under a second.
 */
'use strict';

/**
 * How long a command must keep running before its identity is read.
 *
 * NOTE: 87% of 131 measured runs ended within 10 s (p50 0.8 s), so they never
 * pay for the read. A stop that comes earlier than this still has an identity:
 * run-checked.cjs's stopChild reads it then (rereadIdentity), which is safe for
 * the same reason the spawn-time read is — our ChildProcess handle pins the
 * PID until `exit`.
 */
const IDENTITY_READ_DELAY_MS = 10_000;

function hasExited(child) {
  return (
    (child.exitCode !== null && child.exitCode !== undefined) ||
    (child.signalCode !== null && child.signalCode !== undefined)
  );
}

function defaultSchedule(fn, ms) {
  const timer = setTimeout(fn, ms);
  // The timer must not keep run-checked alive after the command has ended.
  if (typeof timer.unref === 'function') timer.unref();
  return timer;
}

/**
 * Read a spawned command's identity later, unless it ends or is cancelled first.
 *
 * @param {object} child - Spawned command / 起動したコマンド
 * @param {(child: object) => unknown} read - Starts the identity read / 身元の読み取りを始める関数
 * @param {{schedule?: Function, cancel?: Function, delayMs?: number}} [deps] - Timer injection / タイマーの差し替え
 * @returns {{cancel: () => void}} Handle to drop the pending read / 予約を取り消すハンドル
 */
function deferIdentityRead(child, read, deps = {}) {
  if (!child || !Number.isInteger(child.pid) || child.pid <= 0) return { cancel: () => {} };
  const schedule = deps.schedule || defaultSchedule;
  const cancel = deps.cancel || clearTimeout;
  let done = false;
  const timer = schedule(() => {
    if (done || hasExited(child)) return;
    done = true;
    try {
      read(child);
    } catch {
      // A failed read leaves no record; the stop reads the identity itself.
    }
  }, deps.delayMs ?? IDENTITY_READ_DELAY_MS);
  return {
    cancel: () => {
      done = true;
      cancel(timer);
    },
  };
}

module.exports = { IDENTITY_READ_DELAY_MS, deferIdentityRead };
