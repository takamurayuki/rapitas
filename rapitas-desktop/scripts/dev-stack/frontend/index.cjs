'use strict';
/**
 * frontend
 *
 * Wires the frontend start and restart, the RSS/CPU watchdog, the .next
 * cleanup and the liveness check (task 1656). The restart and the monitors
 * call each other, so the modules never require one another: the late-bound
 * calls are handed over here. The shared state stays in dev.js.
 */
const { createNextCache } = require('./next-cache.cjs');
const { createFrontendProcess } = require('./process.cjs');
const { createFrontendWatchdog } = require('./watchdog.cjs');
const { createFrontendLiveness } = require('./liveness.cjs');

/**
 * @param {object} deps - state (getters/setters over dev.js's variables), log,
 *   repoRoot, frontendDir, dataDir, frontendReadyTimeoutMs, ownerToken,
 *   killProcessTree, sleepSync, hasListenEntry, forceKillAllOnPort,
 *   writeFrontendPidFile, isPortListening, and the test-only overrides of each
 *   module / 共有状態・設定・関数群・テスト用の差し替え
 * @returns {object} startFrontendProcess, restartFrontend,
 *   maybeClearStaleNextCache, frontendNextCacheIsStale, startFrontendWatchdog,
 *   startFrontendLiveness, stopFrontendMonitors / 画面の操作
 */
function createFrontendControl(deps) {
  // Read and written only by the frontend modules; one object, so each holds
  // the same live values rather than a copy.
  const fe = { isFrontendRestarting: false, frontendStartedAt: 0, frontendExited: false };
  let proc;
  const restartFrontend = (reason, opts) => proc.restartFrontend(reason, opts);
  const { maybeClearStaleNextCache, frontendNextCacheIsStale } = createNextCache(deps);
  const watchdog = createFrontendWatchdog({ ...deps, fe, restartFrontend });
  const liveness = createFrontendLiveness({ ...deps, fe, restartFrontend });
  proc = createFrontendProcess({
    ...deps,
    fe,
    maybeClearStaleNextCache,
    resetWatchdog: watchdog.reset,
  });

  /** Stops the monitors before a cleanup, so none of them recycles mid-way. */
  function stopFrontendMonitors() {
    watchdog.stopTimer();
    liveness.stop();
    watchdog.stopSampler();
  }

  return {
    startFrontendProcess: proc.startFrontendProcess,
    restartFrontend: proc.restartFrontend,
    maybeClearStaleNextCache,
    frontendNextCacheIsStale,
    startFrontendWatchdog: watchdog.startFrontendWatchdog,
    startFrontendLiveness: liveness.startFrontendLiveness,
    stopFrontendMonitors,
  };
}

module.exports = { createFrontendControl };
