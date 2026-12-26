'use strict';
/**
 * backend/restart
 *
 * The full restart (pull, dependencies, database, start) and the lighter hot
 * restart. Stopping and spawning themselves belong to stop.cjs and start.cjs.
 */
const { consumeSkipPullMarker } = require('./skip-pull-marker.cjs');

/**
 * @param {object} deps - state, the stop/start/dependency/crash functions, the
 *   stray stoppers, syncDatabaseAndGenerateClient, pullLatestOnLaunch,
 *   restartFrontend, frontendNextCacheIsStale, kickTauriRebuild, dataDir (for
 *   the restart-only marker), devSessionLog /
 *   共有状態・停止と起動と依存同期の関数・dev.js 側の後処理
 * @returns {object} restartBackend, hotRestartBackend / 再起動関数
 */
function createRestart(deps) {
  const { state, stopBackendCompletely, startBackend, runDependencySync } = deps;
  const { takeFrontendStoppedForDeps, resetCrashes, syncDatabaseAndGenerateClient } = deps;
  const { killStrayBunProcesses, killStrayPlaywrightWorkers, killStrayBackendHelpers } = deps;
  const { pullLatestOnLaunch, restartFrontend } = deps;
  const { frontendNextCacheIsStale, kickTauriRebuild, dataDir, devSessionLog } = deps;

  /**
   * バックエンドを再起動する（完全停止 → DB同期 → 起動）
   *
   * NOTE: 一時期このステップの後にフロントエンドも毎回リサイクルしていたが
   * (bdaa4e5e)、日常の大半を占める「バックエンドのコードだけ変えた」ケースでも
   * 毎回フロントエンドを数秒間道連れで落とすことになり、その間 useBackendHealth /
   * useExecutingTasksPolling 等のポーリングが軒並みタイムアウトで騒がしくなる
   * (実際にユーザー環境で確認、AbortError の連続ログ)。フロントエンドの再起動が
   * 本当に必要なのは NEXT_PUBLIC_* のようなビルド時env変数を変えた時だけで、
   * それは既に発生源(この変数の値そのもの)で修正済み・レア。バックエンドのみの
   * 再起動に戻し(a7d4bc36以前の挙動)、env変数変更のような例外的なケースは
   * 引き続き手動でのフルプロセス再起動を必要とする。restartFrontend() 自体は
   * メモリwatchdogからの呼び出し用に残す。
   *
   * NOTE: 過去に「再起動しても前のプロセスに接続されたままになり、画面が
   * 読み込み中のまま固まる」という報告があった。stopBackendCompletely は
   * dev.js が spawn した`backend`変数(シェルラッパー)のツリーkillだけを行う
   * ため、それとは別に生き残った残留プロセス — 特に、バックエンドが自分の
   * graceful shutdown フックを経由せず終了した場合(クラッシュ・強制kill)に
   * 残る stray な bun.exe や、プレビュー機能が node で spawn する
   * playwright-worker.mjs (+配下のヘッドレスブラウザ) — は対象外だった。
   * 新しいバックエンドの起動前にこれらを一掃することで、再起動後に古い
   * プロセスへ迷い込む余地を無くす。
   *
   * @param {boolean} processAlreadyExited - trueの場合、プロセスが既に終了済み（シャットダウンAPIスキップ）
   */
  async function restartBackend(processAlreadyExited = false) {
    if (state.isBackendRestarting) {
      console.log('  Backend restart already in progress, skipping...');
      return;
    }
    state.isBackendRestarting = true;
    try {
      await restartBackendInner(processAlreadyExited);
    } finally {
      state.isBackendRestarting = false;
    }
  }

  async function restartBackendInner(processAlreadyExited) {
    console.log('\n🔄 Restarting backend server...');
    console.log('  Step 1/6: Stopping backend completely...');
    await stopBackendCompletely(processAlreadyExited);

    console.log('  Step 2/6: Cleaning up stray processes...');
    killStrayBunProcesses();
    killStrayPlaywrightWorkers();
    killStrayBackendHelpers();

    // NOTE(#1563): the app's 再起動 restarts only the backend, so dev.js lives
    // on and main() never pulls again — a merge on origin stayed out until a
    // full dev:tauri relaunch (2026-11-15: the new colours did not show). Pull
    // here, before the dependency and Prisma steps below, so they see what was
    // pulled. A no-op after a self-deploy, which has already pulled. A change
    // to dev.js itself still needs a relaunch; describePull says so.
    //
    // NOTE: The phone's 「再起動だけ（更新しない）」 (POST /deploy/restart) leaves a
    // one-shot marker before its exit 75; honour it by skipping the pull this
    // once. Every other exit 75 (/deploy/now, automatic restarts) has none.
    // A marker that is there but unreadable also skips (the user asked for no
    // update); consumeSkipPullMarker has already warned about it.
    const marker = consumeSkipPullMarker(dataDir);
    if (marker.skip) {
      const unreadable = marker.reason === 'read-failed';
      console.log(
        unreadable
          ? '  Step 3/6: Skipping the pull — a restart-only marker is there but could not be read.'
          : '  Step 3/6: Skipping the pull — this restart was requested as restart-only.',
      );
      try {
        devSessionLog.appendDevEvent('dev_pull', {
          action: unreadable ? 'skipped-marker-unreadable' : 'skipped-restart-only',
          trigger: 'restart',
          ...(unreadable ? { code: marker.code } : {}),
        });
      } catch {
        // NOTE: Logging must never stop the restart, as in dev-pull.cjs.
      }
    } else {
      if (marker.reason !== 'none') {
        console.warn(`  Ignored the restart-only marker (${marker.reason}); pulling as usual.`);
      }
      console.log('  Step 3/6: Pulling the latest commits...');
      await pullLatestOnLaunch('restart');
    }

    // NOTE(#1403): exit 75 follows a self-deploy `git merge --ff-only`, which
    // never reinstalls. Sync node_modules to the pulled lockfiles while the
    // backend is down (Windows locks its native files while it runs).
    console.log('  Step 4/6: Syncing dependencies with the committed lockfiles...');
    if (!runDependencySync('restart')) return;

    console.log('  Step 5/6: Syncing database and generating Prisma Client...');
    try {
      syncDatabaseAndGenerateClient();
    } catch (err) {
      console.error('❌ Failed to sync database during restart:', err.message);
      console.log('  Attempting to start backend without DB sync...');
    }

    console.log('  Step 6/6: Starting backend...');
    resetCrashes(); // フルリスタート時はクラッシュカウンターをリセット
    startBackend();
    console.log('✅ Backend restart completed.');
    if (takeFrontendStoppedForDeps()) {
      restartFrontend('dependencies-reinstalled').catch((err) =>
        console.error('❌ Frontend restart after dependency sync failed:', err.message || err),
      );
    }

    // バックエンド再起動はユーザーが「コード変更を反映したい」タイミング。
    // フロントは長寿命プロセスで .next キャッシュだけが git HEAD から乖離していく
    // (2026-08-05 の CPU スピンはこれ: 再起動ボタンでは backend しか再起動されず
    // stale cache が生き残った)。乖離を検知したらフロントも道連れでリサイクルする。
    if (frontendNextCacheIsStale()) {
      console.log(
        "🔄 git HEAD drifted from the frontend's .next build — recycling frontend too...",
      );
      restartFrontend('next-cache-drift-after-backend-restart').catch((err) =>
        console.error('❌ Frontend recycle failed:', err.message || err),
      );
    }

    // 同じ理由で Rust も見る。exit 75 の自己デプロイは backend の子プロセスを
    // 撃ち直すだけで dev.js 自身は生き続けるため、main() は二度と走らない。
    // 起動時だけに置くと、マージで入ってきた Rust 変更が永久に再ビルドされない。
    kickTauriRebuild('after-backend-restart');
  }

  /**
   * ホットリスタート: DB同期をスキップした軽量リスタート
   * ファイル変更検出時に使用。stopBackendCompletely() でグレースフルシャットダウンを経由する。
   */
  async function hotRestartBackend() {
    if (state.isHotRestarting || state.isBackendRestarting) {
      console.log('  Backend restart already in progress, skipping hot restart...');
      return;
    }
    state.isHotRestarting = true;
    // full restart 側と同じガードも立てる。別変数のままでは hot と full が
    // 互いを素通りして二重 spawn になる(2026-10-10 の 3 重起動の経路)。
    state.isBackendRestarting = true;
    try {
      console.log('\n🔥 Hot-restarting backend server...');
      console.log('  Step 1/3: Stopping backend completely...');
      await stopBackendCompletely();

      // Cheap when healthy — the cache check returns after two console.logs — but
      // it is the only thing that repairs a broken generated client. Without it a
      // corrupted client survives every hot restart, and hot restart is the path
      // the auto-update takes, so nothing ever regenerates: on 2026-08-28 a
      // client carrying a `cpuTimeMs` column that no schema declares survived
      // 13 hours and every restart, failing every agentExecution query.
      console.log('  Step 2/3: Verifying the generated Prisma Client...');
      try {
        syncDatabaseAndGenerateClient();
      } catch (err) {
        console.error('❌ Prisma client check failed during hot restart:', err.message);
        console.log('  Starting backend anyway — the previous client is still in place.');
      }

      console.log('  Step 3/3: Starting backend...');
      resetCrashes(); // ホットリスタート時はクラッシュカウンターをリセット
      startBackend();
      console.log('✅ Hot restart completed.');
    } catch (err) {
      console.error('❌ Hot restart failed:', err.message || err);
    } finally {
      state.isHotRestarting = false;
      state.isBackendRestarting = false;
      state.lastRestartCompletedAt = Date.now();
    }
  }

  return { restartBackend, hotRestartBackend };
}

module.exports = { createRestart };
