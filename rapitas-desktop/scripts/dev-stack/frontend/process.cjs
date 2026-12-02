'use strict';
/**
 * frontend/process
 *
 * Spawns the frontend (pnpm run dev → next dev) and recycles it. It never
 * touches the backend (:3001). Deciding when to recycle belongs to watchdog.cjs
 * and liveness.cjs.
 */
const childProcess = require('child_process');
const sharedDevOwner = require('../../dev-owner.cjs');
const frontendWatch = require('../../frontend-watch/index.cjs');
const frontendReady = require('../../wait-for-frontend-ready.cjs');

/**
 * @param {object} deps - state (getters/setters over dev.js's variables), fe
 *   (the frontend-only flags), log, frontendDir, frontendReadyTimeoutMs,
 *   ownerToken, killProcessTree, sleepSync, the port helpers,
 *   writeFrontendPidFile, maybeClearStaleNextCache, resetWatchdog, and the
 *   test-only overrides env, spawn, owner, holdFrontendDown, waitForFrontendReady /
 *   共有状態・画面だけの状態・設定・関数群・テスト用の差し替え
 * @returns {object} startFrontendProcess, restartFrontend / 画面の起動と再起動
 */
function createFrontendProcess(deps) {
  const { state, fe, log, frontendDir, frontendReadyTimeoutMs, ownerToken } = deps;
  const { killProcessTree, sleepSync, hasListenEntry, forceKillAllOnPort } = deps;
  const { writeFrontendPidFile, maybeClearStaleNextCache, resetWatchdog } = deps;
  const env = deps.env || process.env;
  const spawn = deps.spawn || childProcess.spawn;
  const devOwner = deps.owner || sharedDevOwner;
  const holdFrontendDown = deps.holdFrontendDown || frontendWatch.holdFrontendDown;
  const waitForFrontendReady = deps.waitForFrontendReady || frontendReady.waitForFrontendReady;

  /**
   * フロントエンド(pnpm run dev → next dev)プロセスを spawn する。
   * 起動時とリサイクル時の両方から呼ばれる。
   */
  function startFrontendProcess() {
    state.frontend = spawn('pnpm', ['run', 'dev'], {
      cwd: frontendDir,
      stdio: 'inherit',
      shell: true,
      env: devOwner.buildOwnedEnv(
        {
          ...env,
          PORT: String(state.actualFrontendPort),
          // 127.0.0.1, NOT "localhost": a `localhost` target made the webview try
          // [::1]:3001 first, and Windows silently drops that SYN (no RST), so
          // every API call paid the ~200-300ms happy-eyeballs fallback — the
          // "notifications load slowly" symptom (2026-09-06, measured 210ms vs
          // 1ms connect). The IP literal makes writes from the localhost:3000
          // page Sec-Fetch-Site: cross-site; createCrossSiteGuard() (middleware/
          // local-auth.ts) now accepts those when the Origin is allow-listed, so
          // POST/PUT/PATCH/DELETE keep working. Changing this value changes the
          // deps-hash and clears the .next cache once (dev-with-cache-check.js).
          NEXT_PUBLIC_API_BASE_URL: `http://127.0.0.1:${state.actualBackendPort}`,
        },
        ownerToken(),
      ),
    });
    devOwner.recordSpawnIdentitySync(state.frontend);
    state.frontend.on('error', (err) => console.error('Frontend error:', err));
    // NOTE: Bound to THIS child: restartFrontend kills the old one right before
    // spawning, and its late 'exit' must not mark the replacement dead (#1230).
    // state.frontend is read on every exit, never copied when the child starts.
    const child = state.frontend;
    fe.frontendExited = false;
    child.on('exit', (code, signal) => {
      if (state.frontend !== child) return;
      fe.frontendExited = true;
      if (!state.isCleaningUp && !fe.isFrontendRestarting) {
        log.warn(`Frontend dev server exited (code ${code}, signal ${signal ?? 'none'}).`);
      }
    });
    fe.frontendStartedAt = Date.now();
    if (state.frontend.pid) writeFrontendPidFile(state.frontend.pid);
  }

  /**
   * フロントエンド dev サーバーのみを再起動する。バックエンド(:3001)には一切触れない。
   *
   * @param {string} reason リサイクル理由(ログ用) / リサイクルのトリガー理由
   * @param {{ forceClearCache?: boolean }} [opts] forceClearCache: HEAD 不変でも
   *   .next を無条件削除する(スピン検知時) / キャッシュ強制削除オプション
   */
  async function restartFrontend(reason, opts = {}) {
    if (fe.isFrontendRestarting) return;
    fe.isFrontendRestarting = true;
    try {
      console.log(`\n🔄 Recycling frontend dev server (reason: ${reason})...`);
      killProcessTree(state.frontend);
      const killedAt = Date.now();
      sleepSync(1000);
      // フロントエンドポートのみ確実に解放(バックエンドポートは対象外)
      if (hasListenEntry(state.actualFrontendPort)) {
        forceKillAllOnPort(state.actualFrontendPort);
      }
      // リサイクルは常にキャッシュ整合性を確認してから起動する。放置すると
      // 「プロセスは新しいがキャッシュは腐ったまま」でスピンが再発する
      // (2026-08-05 の実例: 再起動しても 70%+ が続き .next 手動削除で解消)。
      maybeClearStaleNextCache(opts.forceClearCache === true);
      // デスクトップ側が停止に気づくまで待つ。その間の終了や依存同期の失敗では起動しない。
      const aborted = () => state.isCleaningUp || state.dependencySyncBlocked;
      if (!(await holdFrontendDown(killedAt, aborted))) return;
      startFrontendProcess();
      resetWatchdog();
      // Same reason as the startup wait: a recycle also leaves the screen
      // unreachable for a full recompile, and announcing it as recycled before
      // it serves anything is what sends someone to an unreachable page.
      await waitForFrontendReady({
        port: state.actualFrontendPort,
        timeoutMs: frontendReadyTimeoutMs,
        log: { info: (m) => console.log(m), warn: (m) => log.warn(m) },
      });
      console.log(
        `✅ Frontend dev server recycled on :${state.actualFrontendPort} (backend untouched).`,
      );
    } finally {
      fe.isFrontendRestarting = false;
    }
  }

  return { startFrontendProcess, restartFrontend };
}

module.exports = { createFrontendProcess };
