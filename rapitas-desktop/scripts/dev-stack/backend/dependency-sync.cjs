'use strict';
/**
 * backend/dependency-sync
 *
 * Runs the dependency sync (dep-sync.cjs) before a backend start or restart and
 * reports its outcome. It starts neither server.
 */
const sharedDepSync = require('../../dep-sync.cjs');

/**
 * @param {object} deps - state, log, devSessionLog, repoRoot, killProcessTree,
 *   sleepSync, hasListenEntry, forceKillAllOnPort, showBalloon, syncForLaunch? /
 *   共有状態・ログ・停止とポートの関数・テスト用の差し替え
 * @returns {object} runDependencySync, takeFrontendStoppedForDeps / 同期関数とフロント停止の印
 */
function createDependencySync(deps) {
  const { state, log, devSessionLog, repoRoot, killProcessTree } = deps;
  const { sleepSync, hasListenEntry, forceKillAllOnPort, showBalloon } = deps;
  const syncForLaunch = deps.syncForLaunch || sharedDepSync.syncForLaunch;

  // Set when syncForLaunch stopped the frontend to reinstall it; the restart
  // path brings it back once the backend is up.
  let frontendStoppedForDeps = false;

  /**
   * Bring node_modules in line with the committed lockfiles (see dep-sync.cjs).
   * On failure nothing is started: running on dependencies that do not match
   * the code is how the 2026-10-16 Tauri bump broke the next launch.
   *
   * @param {'startup'|'restart'} phase - Caller, for logs / 呼び出し元
   * @returns {boolean} True when it is safe to start / 起動してよいか
   */
  function runDependencySync(phase) {
    const result = syncForLaunch({
      repoRoot,
      log: { info: (m) => console.log(m), warn: (m) => log.warn(m), error: (m) => log.error(m) },
      stopFrontend: () => {
        console.log('  Stopping the frontend so its dependencies can be reinstalled...');
        killProcessTree(state.frontend);
        sleepSync(1000);
        if (hasListenEntry(state.actualFrontendPort)) forceKillAllOnPort(state.actualFrontendPort);
      },
    });
    if (result.frontendStopped && phase === 'restart') frontendStoppedForDeps = true;
    if (result.desktopStale) {
      showBalloon(
        'rapitas: デスクトップの依存関係が更新されました',
        'アプリを再起動すると反映されます (npm run tauri が自動でインストールします)。',
      );
    }
    devSessionLog.appendDevEvent('dep_sync', {
      phase,
      ok: result.ok,
      status: result.status,
      reason: result.reason,
      installed: result.installed,
      failedPackage: result.failedPackage,
    });
    if (result.ok) return true;
    // The liveness check must not bring the frontend back on the tree that
    // failed to install.
    state.dependencySyncBlocked = true;
    frontendStoppedForDeps = false;
    log.error(
      `Dependency sync failed (${result.reason}) — ${phase === 'restart' ? 'backend restart refused' : 'startup aborted'}.`,
    );
    showBalloon(
      phase === 'restart'
        ? 'rapitas: 依存関係の更新に失敗し再起動を中止しました'
        : 'rapitas: 依存関係の更新に失敗し起動を中止しました',
      `${result.failedPackage || 'toolchain'}: ${result.reason}。ログの手順で修正後、アプリを再起動してください。`,
    );
    return false;
  }

  /**
   * Reads and clears the "frontend was stopped for a reinstall" mark.
   *
   * @returns {boolean} True when the frontend must be brought back / 復帰が必要か
   */
  function takeFrontendStoppedForDeps() {
    const stopped = frontendStoppedForDeps;
    frontendStoppedForDeps = false;
    return stopped;
  }

  return { runDependencySync, takeFrontendStoppedForDeps };
}

module.exports = { createDependencySync };
