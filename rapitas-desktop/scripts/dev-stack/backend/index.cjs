'use strict';
/**
 * backend
 *
 * Wires the backend start, crash recovery, stop, dependency sync and restart.
 * They call each other in a cycle, so the modules never require one another:
 * the late-bound calls are handed over here. The shared state stays in dev.js.
 */
const { createNotify } = require('./notify.cjs');
const { createStart } = require('./start.cjs');
const { createCrashRecovery, MAX_CRASH_RETRIES } = require('./crash-recovery.cjs');
const { createStop } = require('./stop.cjs');
const { createDependencySync } = require('./dependency-sync.cjs');
const { createRestart } = require('./restart.cjs');

/**
 * @param {object} deps - state (getters/setters over dev.js's variables), logs,
 *   paths, ownBackendPolicy, dev.js's functions, the port/PID/stray/Prisma
 *   helpers, and the test-only overrides owner, spawn, http, fetch,
 *   syncForLaunch / 共有状態・設定・停止の許可・関数群・テスト用の差し替え
 * @returns {object} startBackend, stopBackendCompletely, runDependencySync,
 *   restartBackend, hotRestartBackend / バックエンドの操作
 */
function createBackendControl(deps) {
  // NOTE: Never read deps.state here — dev.js builds this before some of the
  // variables behind its getters exist.
  let recovery;
  let restart;
  const notify = createNotify({ ...deps, getCrashCount: () => recovery.getCrashCount() });
  const { showBalloon } = notify;
  const dependencySync = createDependencySync({ ...deps, showBalloon });
  const start = createStart({
    ...deps,
    showBalloon,
    maxCrashRetries: MAX_CRASH_RETRIES,
    onExit: (code) => recovery.handleExit(code),
  });
  const { startBackend, cancelStartRetry } = start;
  const { stopBackendCompletely } = createStop({ ...deps, cancelStartRetry });
  const { runDependencySync } = dependencySync;
  recovery = createCrashRecovery({
    ...deps,
    ...notify,
    startBackend,
    runDependencySync,
    restartBackend: (processAlreadyExited) => restart.restartBackend(processAlreadyExited),
  });
  restart = createRestart({
    ...deps,
    ...dependencySync,
    stopBackendCompletely,
    startBackend,
    resetCrashes: recovery.resetCrashes,
  });
  const { restartBackend, hotRestartBackend } = restart;

  return {
    startBackend,
    stopBackendCompletely,
    runDependencySync,
    restartBackend,
    hotRestartBackend,
  };
}

module.exports = { createBackendControl };
