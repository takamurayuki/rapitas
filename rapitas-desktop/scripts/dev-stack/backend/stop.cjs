'use strict';
/**
 * backend/stop
 *
 * Stops the backend dev.js spawned: graceful shutdown, forced stop, port
 * release. Whether it may be force-stopped is dev.js's decision, passed in.
 */
const { backendHandleAfterStop } = require('../../ghost-socket-recovery.cjs');
const { sanitizeForLog } = require('../sanitize-log.cjs');

/**
 * バックエンドプロセスが終了するまで待機する
 * @param {object|null} childProcess 対象の子プロセス
 * @param {number} timeoutMs タイムアウト(ミリ秒)
 * @returns {Promise<boolean>} プロセスが正常に終了したか
 */
function waitForProcessExit(childProcess, timeoutMs = 15000) {
  if (!childProcess || childProcess.killed || childProcess.exitCode !== null) {
    return Promise.resolve(true);
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      resolve(false);
    }, timeoutMs);
    childProcess.on('exit', () => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

/**
 * @param {object} deps - state, ownBackendPolicy, killProcessTree, sleepSync, the
 *   port helpers, removeBackendPidFile, cancelStartRetry, http? /
 *   共有状態・停止の許可・停止とポートの関数・テスト用の差し替え
 * @returns {object} stopBackendCompletely / 停止関数
 */
function createStop(deps) {
  const { state, ownBackendPolicy, killProcessTree, sleepSync } = deps;
  const { waitForPortRelease, forceKillAllOnPort, removeBackendPidFile } = deps;
  const { cancelStartRetry } = deps;

  /**
   * バックエンドを完全に停止する（グレースフルシャットダウン→ポート解放確認）
   * @param {boolean} skipShutdownApi - trueの場合、プロセスが既に終了済みなのでシャットダウンAPIの呼び出しをスキップ
   */
  async function stopBackendCompletely(skipShutdownApi = false) {
    // NOTE: A start-retry armed by a refused start must not fire while this stop
    // awaits the port release: it spawned a backend in that window and the stop
    // then dropped its handle, so a second backend started beside it
    // (2026-11-23 06:53). The caller that stops decides when to start again.
    cancelStartRetry();
    const stoppedBackend = state.backend;
    const isRunning = state.backend && !state.backend.killed && state.backend.exitCode === null;

    if (!skipShutdownApi && isRunning) {
      console.log('  Requesting graceful shutdown of backend...');

      // HTTPでシャットダウンAPIを呼び出す
      try {
        const http = deps.http || require('http');
        await new Promise((resolve, reject) => {
          const req = http.request(
            {
              hostname: '127.0.0.1',
              port: state.actualBackendPort,
              path: '/agents/shutdown',
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              timeout: 5000,
            },
            (res) => {
              let data = '';
              res.on('data', (chunk) => {
                data += chunk;
              });
              res.on('end', () => {
                console.log(`  Shutdown API response: ${sanitizeForLog(res.statusCode)}`);
                resolve(data);
              });
              res.on('error', () => resolve(data)); // レスポンスエラーは無視
            },
          );
          req.on('error', (err) => {
            if (err.code === 'ECONNRESET') {
              // ECONNRESET = バックエンドがシャットダウンリクエストを受信し、
              // ソケットを閉じた可能性が高い。成功とみなしてプロセス終了を待つ。
              console.log('  Shutdown request sent (connection reset - backend is shutting down)');
              resolve('ECONNRESET');
            } else {
              console.log(
                `  Shutdown API unavailable (${sanitizeForLog(err.code || err.message)}), will force stop`,
              );
              reject(err);
            }
          });
          req.on('timeout', () => {
            req.destroy();
            reject(new Error('timeout'));
          });
          req.end();
        });

        // プロセスの終了を待機（最大20秒 - グレースフルシャットダウンには時間がかかる）
        console.log('  Waiting for backend process to exit...');
        const exited = await waitForProcessExit(state.backend, 20000);
        if (!exited) {
          console.log('  Backend did not exit in time, forcing stop...');
          killProcessTree(state.backend, 'dev-restart-backend', ownBackendPolicy);
          // 強制終了後、ソケットクリーンアップのために追加待機
          sleepSync(1500);
        } else {
          console.log('  Backend stopped gracefully.');
          // グレースフルシャットダウン後もソケットクリーンアップのために少し待機
          sleepSync(500);
        }
      } catch {
        // シャットダウンAPIが応答しない場合はフォールバック: 強制終了
        if (isRunning) {
          killProcessTree(state.backend, 'dev-restart-backend', ownBackendPolicy);
          console.log('  Backend force-stopped.');
        }
      }
    } else if (!isRunning) {
      console.log('  Backend process already exited.');
    }

    // ポートが完全に解放されるまで待機
    try {
      await waitForPortRelease(state.actualBackendPort, 20000);
      console.log(`  Port ${sanitizeForLog(state.actualBackendPort)} released successfully.`);
    } catch {
      console.log(
        `  Port ${sanitizeForLog(state.actualBackendPort)} not yet released, forcing cleanup...`,
      );
      const released = forceKillAllOnPort(state.actualBackendPort);
      if (released) {
        console.log(
          `  Port ${sanitizeForLog(state.actualBackendPort)} released after force cleanup.`,
        );
      } else {
        console.log(
          `  Port ${sanitizeForLog(state.actualBackendPort)} still not released (will auto-clear).`,
        );
      }
    }

    // Clear only the handle this stop began with (backendHandleAfterStop).
    state.backend = backendHandleAfterStop(state.backend, stoppedBackend);
    if (state.backend === null) removeBackendPidFile();
  }

  return { stopBackendCompletely };
}

module.exports = { createStop };
