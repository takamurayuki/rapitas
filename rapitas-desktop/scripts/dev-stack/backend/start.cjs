'use strict';
/**
 * backend/start
 *
 * Spawns the backend and retries a refused start. What happens when it exits
 * belongs to crash-recovery.cjs.
 */
const childProcess = require('child_process');
const sharedDevOwner = require('../../dev-owner.cjs');
const { backendStartRetryPlan } = require('../../ghost-socket-recovery.cjs');

/**
 * @param {object} deps - state, log, useWatch, backendDir, dataDir, dbPath,
 *   ownerToken, the port helpers, writeBackendPidFile, showBalloon, onExit,
 *   maxCrashRetries, owner?, spawn? /
 *   共有状態・起動の設定・ポートと PID の関数・終了時の処理・テスト用の差し替え
 * @returns {object} startBackend, cancelStartRetry / 起動関数と再試行の解除
 */
function createStart(deps) {
  const { state, log, useWatch, backendDir, dataDir, dbPath, ownerToken } = deps;
  const { hasListenEntry, getListeningPids, forceKillAllOnPort, writeBackendPidFile } = deps;
  const { showBalloon, onExit, maxCrashRetries } = deps;
  const spawn = deps.spawn || childProcess.spawn;
  const devOwner = deps.owner || sharedDevOwner;

  let backendStartRetries = 0;
  let backendStartRetryTimer = null;

  /**
   * Try the backend start again later. A refused start used to be final: on
   * 2026-11-20 another project's dev server held :3001 for half an hour after it
   * left, and nothing retried once it was gone. It then gave up after 20
   * retries, which needed a manual app restart twice on 2026-11-23; it now never
   * gives up (backendStartRetryPlan).
   */
  function scheduleBackendStartRetry() {
    if (backendStartRetryTimer) return;
    backendStartRetries += 1;
    const plan = backendStartRetryPlan(backendStartRetries);
    if (plan.notify) {
      log.warn(
        `Backend still cannot start after ${backendStartRetries - 1} retries — port ${state.actualBackendPort} is held. Retrying every ${plan.delayMs / 1000}s.`,
      );
      showBalloon(
        'rapitas: バックエンドを起動できません',
        `ポート ${state.actualBackendPort} を別のプロセスが掴んでいます。1分ごとに自動で再試行を続けます。`,
      );
    }
    console.log(
      `  Retrying the backend start in ${plan.delayMs / 1000}s (attempt ${backendStartRetries})...`,
    );
    backendStartRetryTimer = setTimeout(() => {
      backendStartRetryTimer = null;
      startBackend();
    }, plan.delayMs);
  }

  /** Disarms a pending start retry; the attempt count is kept. */
  function cancelStartRetry() {
    if (backendStartRetryTimer) {
      clearTimeout(backendStartRetryTimer);
      backendStartRetryTimer = null;
    }
  }

  /**
   * バックエンドプロセスを起動する
   * @param {number} retryCount - クラッシュリカバリのリトライ回数（内部使用）
   */
  function startBackend(retryCount = 0) {
    // 二重 spawn の最後の歯止め。`backend` は単一変数なので、生きているプロセスを
    // 上書きすると前のプロセスが追跡不能のまま :3001 を LISTEN し続ける
    // (2026-10-10 に 3 重起動として実測)。ガードを足した今も、将来新しい呼び出し
    // 経路が増えたときに静かに再発させないため、ここで弾いて理由を残す。
    if (state.backend && state.backend.exitCode === null && state.backend.signalCode === null) {
      console.error(
        `❌ Refusing to start a second backend: PID ${state.backend.pid} is still running. ` +
          'Stop it first (stopBackendCompletely) — overwriting the handle leaks a ' +
          'process that keeps :3001 LISTENING.',
      );
      return;
    }

    // 誰かがまだバックエンドポートを掴んでいるなら、重ねて bind しない。
    // Windows では同一 addr:port への二重 bind が成立してしまい、接続が新旧の
    // ソケットに分散する(2026-10-10 実測: 生存3つ + 死んだPIDのゴースト1つが
    // 同時 LISTEN し、接続はゴーストに吸われて全滅した)。起動を止めて理由を
    // 出すほうが、黙って4つ目を作るより回復が早い。
    // A ghost (listening, owner dead) is not in getListeningPids, so the check
    // below used to pass and the new backend bound beside it (2026-11-20).
    const port = state.actualBackendPort;
    if (hasListenEntry(port) && getListeningPids(port).size === 0) {
      if (!forceKillAllOnPort(port)) {
        console.error(`❌ Refusing to start the backend: a ghost socket still holds port ${port}.`);
        scheduleBackendStartRetry();
        return;
      }
    }
    const holders = [...getListeningPids(port)].filter((p) => p !== process.pid);
    if (holders.length > 0) {
      console.error(
        `❌ Refusing to start the backend: port ${port} is still held by PID(s) ` +
          `${holders.join(', ')}. Binding a second socket on the same port splits incoming ` +
          'connections between them. Reclaim the port first (forceKillAllOnPort / ' +
          'killGhostHandleHolders) — a held port is recoverable, a duplicate backend is not.',
      );
      scheduleBackendStartRetry();
      return;
    }
    backendStartRetries = 0;

    // Always use dev:stable (no bun --watch) to ensure graceful shutdown handlers run
    const backendScript = 'dev:stable';
    if (retryCount === 0) {
      console.log(`\nBackend mode: dev:stable ${useWatch ? '(fs.watch hot reload)' : '(stable)'}`);
    } else {
      console.log(`\n🔄 Crash recovery attempt ${retryCount}/${maxCrashRetries}...`);
    }

    // NOTE: The owner token lets the backend stop itself when this dev.js is gone
    // (task 1575). Every start, including the exit-75 restart, comes through here.
    state.backend = spawn('bun', ['run', backendScript], {
      cwd: backendDir,
      stdio: 'inherit',
      shell: true,
      env: devOwner.buildOwnedEnv(
        {
          ...process.env,
          TAURI_BUILD: 'true',
          RAPITAS_DB_PROVIDER: 'sqlite',
          DATABASE_URL: `file:${dbPath}`,
          RAPITAS_DATA_DIR: dataDir,
          PORT: String(port),
        },
        ownerToken(),
      ),
    });
    // Exact birth for the restart path; falls back to the spawn window.
    devOwner.recordSpawnIdentitySync(state.backend);

    if (state.backend.pid) {
      writeBackendPidFile(state.backend.pid);
    }

    state.backend.on('error', (err) => console.error('Backend error:', err));

    // 再起動要求の終了コードとクラッシュリカバリを監視
    state.backend.on('exit', onExit);
  }

  return { startBackend, cancelStartRetry };
}

module.exports = { createStart };
