'use strict';
/**
 * lifecycle/shutdown
 *
 * Stops everything dev.js started when it exits. Who may stop our own backend
 * stays dev.js's decision: the policy and `own` are handed in, never named here.
 */
const sharedDevOwner = require('../../dev-owner.cjs');

/**
 * @param {object} deps - state (getters over dev.js's variables, setter for
 *   isCleaningUp), own, ownBackendPolicy, the configured ports (backendPort,
 *   frontendPort, llamaServerPort), sleepSync, killProcessTree,
 *   stopFrontendMonitors, closeFileWatchers, the PID/stray/port helpers, and
 *   the test-only override owner / 共有状態・停止の許可・ポート・関数群・テスト用の差し替え
 * @returns {object} cleanupSync / 終了処理
 */
function createShutdown(deps) {
  const { state, own, ownBackendPolicy, backendPort, frontendPort, llamaServerPort } = deps;
  const { sleepSync, killProcessTree, stopFrontendMonitors, closeFileWatchers } = deps;
  const { cleanupAgentPidFiles, killStrayBunProcesses, killStrayPlaywrightWorkers } = deps;
  const { killStrayBackendHelpers, hasListenEntry, tryGracefulShutdownSync } = deps;
  const { killZombieSocketOwners, forceKillAllOnPort, getListeningPids } = deps;
  const { removeBackendPidFile, removeFrontendPidFile } = deps;
  const devOwner = deps.owner || sharedDevOwner;

  /**
   * 同期的クリーンアップ処理
   * Windows環境ではSIGINTハンドラ内の非同期処理が中断されるため、
   * すべて execSync ベースの同期処理で行う。
   *
   * 四段構えの停止戦略:
   *   0. バックエンドにHTTPでグレースフルシャットダウンを要求（ソケットを正しく閉じるため）
   *   1. 子プロセスの PID ツリーを taskkill で停止
   *   2. ポート番号から残存プロセスを検索・停止（取りこぼし対策）
   *   3. 最終確認: ポートがまだ使用中なら追加でkillを試行
   */
  function cleanupSync() {
    if (state.isCleaningUp) return;
    state.isCleaningUp = true;
    if (state.preserveRunningServers) {
      console.log(
        '  Leaving the running backend/frontend untouched (active agent on another instance).',
      );
      return;
    }

    // フロントエンド監視タイマーを停止(クリーンアップ中のリサイクル発火を防止)
    stopFrontendMonitors();

    // ファイルウォッチャーを先に閉じてリスタート競合を防止
    closeFileWatchers();

    console.log('\nStopping development servers...');
    // NOTE: Identity-verified kills share a 4 s budget (a closing console gives
    // the exit handler ~5 s). Past it, only our own child handles are used; the
    // servers' owner watch cleans up whatever is left (task 1575).
    const { exceeded } = devOwner.withKillBudget(devOwner.CLEANUP_KILL_BUDGET_MS, cleanupSyncSteps);
    if (exceeded) {
      console.warn('  Kill budget exceeded — stopping our own child handles only.');
      for (const child of [state.backend, state.frontend]) {
        if (child && child.exitCode === null && child.signalCode === null) {
          try {
            child.kill('SIGKILL');
          } catch {}
        }
      }
    }
  }

  /** The kill steps of {@link cleanupSync}, run under its kill budget. */
  function cleanupSyncSteps() {
    // Step -1: エージェントCLIプロセス(claude/codex/gemini)・残留bunプロセスの
    // クリーンアップ。以前は起動時(main())にしか呼ばれておらず、停止時にはPIDファイル
    // 追跡済みのゾンビが残ったまま次回起動を待つ形になっていた — 停止のたびに
    // 片付けることで、次回起動前にタスクマネージャーで手動検索する必要をなくす。
    cleanupAgentPidFiles();
    killStrayBunProcesses();
    killStrayPlaywrightWorkers();
    killStrayBackendHelpers();

    // Step 0: バックエンドにグレースフルシャットダウンを要求
    // これによりリスニングソケットが正しく閉じられ、次回起動時のポート競合を防止
    if (hasListenEntry(state.actualBackendPort)) {
      console.log('  Step 0: Requesting graceful shutdown via HTTP...');
      const shutdownOk = tryGracefulShutdownSync(state.actualBackendPort);
      if (shutdownOk) {
        // シャットダウンAPIはリスニングソケットを即座に閉じるので、十分に待つ
        // バックエンドがグレースフルに終了するまで最大4秒待機
        console.log('  Waiting for backend to complete graceful shutdown...');
        sleepSync(4000);
        if (!hasListenEntry(state.actualBackendPort)) {
          console.log('  Backend shut down gracefully, port released.');
          // フロントエンドも停止
          killProcessTree(state.frontend);
          removeBackendPidFile();
          removeFrontendPidFile();
          console.log('  Cleanup completed.');
          return;
        }
        console.log('  Port still in use after graceful shutdown, proceeding with force kill...');
      } else {
        console.log('  Graceful shutdown request failed, proceeding with force kill...');
      }
    }

    // Step 1: 子プロセスツリーを停止
    console.log('  Step 1: Killing child process trees...');
    killProcessTree(state.backend, 'dev-cleanup', ownBackendPolicy);
    killProcessTree(state.frontend);

    // 子プロセスkill後、ソケット解放を少し待つ
    sleepSync(1000);

    // Step 2: ポートベースで残存プロセスを停止（子プロセスkillで漏れた孫プロセス対策）
    console.log('  Step 2: Ensuring ports are released...');

    const portsToClean = new Set([
      state.actualBackendPort,
      state.actualFrontendPort,
      backendPort,
      frontendPort,
      llamaServerPort,
    ]);

    for (const port of portsToClean) {
      // CLOSE_WAIT/FIN_WAIT_2 のゾンビソケット所有プロセスもkill
      killZombieSocketOwners(port);
      if (hasListenEntry(port)) {
        console.log(`  Port ${port} still in use, force killing...`);
        forceKillAllOnPort(port);
      }
    }

    // Step 3: 最終確認 - まだ残っている場合は個別PIDを直接killして待機
    console.log('  Step 3: Final verification...');
    let allClean = true;
    for (const port of portsToClean) {
      if (hasListenEntry(port)) {
        allClean = false;
        const pids = getListeningPids(port);
        for (const pid of pids) {
          try {
            // ツリーではなく PID のみ（ツリー停止が失敗した場合の補完）
            devOwner.forceKillPid(pid, own('dev-cleanup', `cleanup-direct ${port}`));
            console.log(`  Direct-killed PID ${pid} on port ${port}`);
          } catch {}
        }
        sleepSync(1000);
        if (hasListenEntry(port)) {
          console.log(
            `  ⚠️  Port ${port} could not be released (zombie socket, will auto-clear in ~2min).`,
          );
        } else {
          console.log(`  Port ${port} released after direct kill.`);
        }
      } else {
        console.log(`  Port ${port} is free.`);
      }
    }

    if (allClean) {
      console.log('  All ports released successfully.');
    }

    removeBackendPidFile();
    removeFrontendPidFile();
    console.log('  Cleanup completed.');
  }

  return { cleanupSync };
}

module.exports = { createShutdown };
