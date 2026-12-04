'use strict';
/**
 * port-free
 *
 * Frees a port before dev.js starts a server on it.
 */
const { classifyOccupancy, describePortConflict } = require('../port-ownership.cjs');
const devOwner = require('../dev-owner.cjs');
const portQuery = require('./port-query.cjs');

/**
 * @param {object} deps - own, sleepSync, backendPort, forceStop, the agent check,
 *   the preserve marker, the identity check and the port/ghost stoppers /
 *   停止の文脈・実行中確認・停止抑止の記録・身元判定・停止関数
 * @returns {object} ensurePortAvailable / ポート確保関数
 */
function createPortFreer(deps) {
  const { own, sleepSync, backendPort: BACKEND_PORT, forceStop } = deps;
  const { isAgentExecutionActive, markPreserveRunningServers, isRapitasOwnedProcess } = deps;
  const { killZombieSocketOwners, forceKillAllOnPort } = deps;
  const { killGhostHandleHolders, captureGhostSocketDiagnostics } = deps;
  const { forceKillPid, queryWin32Processes } = deps.owner || devOwner;
  const query = deps.query || portQuery;
  const { hasListenEntry, getListeningPids, getProcessesOnPort } = query;
  const { tryGracefulShutdownViaHttp, waitForPortRelease } = query;

  /**
   * ポートの確保
   * 1. バックエンドポートならグレースフルシャットダウンを試行
   * 2. プロセスが使用中 → forceKillAllOnPort でリトライ付きkill
   * 3. ポートベースkill + 直接PID kill の二段構え
   * 4. それでもダメなら waitForPortRelease でポーリング
   * 5. LISTEN状態のプロセスが無ければTIME_WAIT/CLOSE_WAITのみ → reusePortで対応可能なので続行
   * @returns {Promise<number>} 使用するポート番号
   */
  async function ensurePortAvailable(port) {
    // netstat (cheap) gates the PowerShell zombie sweep (slow cold start). When
    // the port has no sockets at all — the common "clean restart" case — skip
    // Get-NetTCPConnection entirely instead of paying for it every start.
    if (getProcessesOnPort(port).size > 0) {
      // CLOSE_WAIT/FIN_WAIT_2 のゾンビソケット所有プロセスを先にkill
      killZombieSocketOwners(port);
    }

    if (!hasListenEntry(port)) return port;

    console.log(`  Port ${port} is in use, attempting cleanup...`);

    // LISTEN状態のPIDを特定してログ出力
    const listeningPids = getListeningPids(port);
    if (listeningPids.size > 0) {
      console.log(
        `  Found LISTENING process(es) on port ${port}: PID ${[...listeningPids].join(', ')}`,
      );
    }

    // Say so when the port belongs to another program entirely. Until now
    // the only hint was forceKillAllOnPort's terse "does not look
    // rapitas-related" line, buried among the kill retries, so the
    // 2026-10-29 Rails collision looked like rapitas simply showing another
    // project. This only reports: the kill decision and its identity guard
    // are unchanged, because "not confirmed ours" also covers our own
    // orphaned bun.exe (see port-ownership.cjs).
    if (listeningPids.size > 0) {
      const occupants = [...listeningPids].map((pid) => {
        const procs = queryWin32Processes(`ProcessId=${pid}`);
        return {
          pid,
          name: procs[0] ? procs[0].Name : null,
          commandLine: procs[0] ? procs[0].CommandLine : null,
        };
      });
      const occupancy = classifyOccupancy({ occupants, isRapitasOwned: isRapitasOwnedProcess });
      if (occupancy.kind === 'foreign') {
        for (const line of describePortConflict({ port, foreign: occupancy.foreign })) {
          console.warn(line);
        }
      }
    }

    // バックエンドポートの場合、まずエージェント実行中かチェック
    if (port === BACKEND_PORT && hasListenEntry(port)) {
      console.log(`  Checking if agent is active on port ${port}...`);
      const agentActive = await isAgentExecutionActive();
      if (agentActive && !forceStop) {
        console.log(`  ⚠️  Agent execution detected on port ${port}!`);
        console.log(`  → Cannot shutdown active agent session. Exiting to prevent disruption.`);
        console.log(`  → Please wait for agent to complete, or run "npm run dev:force" to`);
        console.log(`    force-stop everything (including the in-progress agent) and restart.`);
        // NOTE: process.exit() fires the 'exit' handler, whose cleanupSync() used to
        // request a graceful shutdown of the very backend we just declined to touch
        // (and killed the tracked agent CLI as a "zombie"). The guard therefore
        // destroyed the agent it existed to protect (2026-09-05). Flag the exit so
        // cleanup leaves the foreign servers alone.
        markPreserveRunningServers();
        process.exit(1);
      }
      if (agentActive && forceStop) {
        console.log(
          `  ⚠️  Agent execution detected on port ${port}, but --force was passed — stopping anyway.`,
        );
      } else {
        console.log(`  No active agent detected. Attempting graceful shutdown on port ${port}...`);
      }
      const shutdownRequested = await tryGracefulShutdownViaHttp(port);
      if (shutdownRequested) {
        // シャットダウンAPIはリスニングソケットを即座に閉じるので、短時間で解放されるはず
        try {
          await waitForPortRelease(port, 10000);
          console.log(`  Port ${port} released after graceful shutdown.`);
          return port;
        } catch {
          console.log(`  Graceful shutdown did not release port in time, forcing...`);
        }
      } else {
        console.log(`  Graceful shutdown API not available, will force kill.`);
      }
    } else if (port === BACKEND_PORT) {
      // ポートがリスニング状態でない場合、バックエンドが動いていない
      console.log(`  Backend port ${port} is not in use, can start safely.`);
    }

    // リトライ付きで確実にプロセスを停止（ツリーkill）
    const released = forceKillAllOnPort(port);
    if (released) {
      console.log(`  Port ${port} is now available.`);
      return port;
    }

    // ツリーkillで失敗した場合、直接PID kill（/T なし）を試行
    console.log(`  Tree kill failed, attempting direct PID kill on port ${port}...`);
    // 少し待って netstat の状態を更新させる
    sleepSync(500);
    const pids = getListeningPids(port);
    if (pids.size === 0) {
      console.log(`  No active processes found on port ${port} (may be zombie sockets).`);
      const reportedPid = [...getProcessesOnPort(port)][0] ?? null;
      if (reportedPid !== null) {
        killGhostHandleHolders(port);
        captureGhostSocketDiagnostics(port, reportedPid);
      }
    }
    for (const pid of pids) {
      // Same identity guard as forceKillAllOnPort — this fallback path must not
      // become a way to bypass it for a process we already declined to kill.
      if (!isRapitasOwnedProcess(pid)) {
        console.warn(
          `  PID ${pid} on port ${port} does not look rapitas-related — skipping direct kill.`,
        );
        continue;
      }
      try {
        forceKillPid(pid, own('dev-port-free', `port-direct ${port}`));
        console.log(`  Direct-killed PID ${pid} on port ${port}`);
      } catch (err) {
        const errMsg = err.message || err.stderr?.toString() || '';
        // 「見つかりません」エラーはプロセスが既に終了しているので成功とみなす
        if (
          errMsg.includes('見つかりません') ||
          errMsg.includes('not found') ||
          errMsg.includes('not be found')
        ) {
          console.log(`  PID ${pid} already terminated.`);
        } else {
          console.log(`  Failed to kill PID ${pid}: ${errMsg || 'unknown error'}`);
        }
      }
    }

    // forceKill 後、ソケットの解放を十分に待つ（最大15秒）
    // Windows TCPスタックがポートを完全に解放するまでには時間がかかる
    sleepSync(1500);
    try {
      await waitForPortRelease(port, 15000);
      console.log(`  Port ${port} is now available (after wait).`);
      return port;
    } catch {
      // ポートが解放されなかった場合の最終チェック:
      // LISTEN状態のプロセスが残っているか確認
      const remainingPids = getListeningPids(port);
      if (remainingPids.size === 0) {
        // LISTEN状態のプロセスは無い = TIME_WAIT/CLOSE_WAITのゾンビソケットのみ
        // バックエンドは reusePort: true なのでバインド可能
        console.log(
          `  ⚠️  Port ${port} has zombie sockets (TIME_WAIT/CLOSE_WAIT) but no active listener.`,
        );
        console.log(`  → Proceeding anyway (backend uses reusePort for TIME_WAIT handling).`);
        const reportedPid = [...getProcessesOnPort(port)][0] ?? null;
        if (reportedPid !== null) {
          killGhostHandleHolders(port);
          captureGhostSocketDiagnostics(port, reportedPid);
        }
        return port;
      }

      // LISTEN状態のプロセスがまだ残っている → 本当にkillできなかった
      console.log(
        `  ⚠️  Port ${port} still has active listener(s): PID ${[...remainingPids].join(', ')}`,
      );
      console.log(`  → Attempting one final kill...`);

      // 最終手段: 身元確認つきの停止（ハンドルの Kill）をもう一度試す。
      for (const pid of remainingPids) {
        // Last-resort kill path — still gated by the same identity guard.
        if (!isRapitasOwnedProcess(pid)) {
          console.warn(
            `  PID ${pid} on port ${port} does not look rapitas-related — skipping last-resort kill.`,
          );
          continue;
        }
        try {
          forceKillPid(pid, own('dev-port-free', `port-last-resort ${port}`));
          console.log(`  Killed PID ${pid} (last resort).`);
        } catch {
          console.log(`  Last-resort kill failed for PID ${pid}.`);
        }
      }

      sleepSync(2000);

      if (!hasListenEntry(port)) {
        console.log(`  Port ${port} is now available (after last-resort kill).`);
        return port;
      }

      // 本当にダメな場合はエラーメッセージを出すが、process.exit(1)はしない
      // reusePort により起動できる可能性があるため、試行を続行
      console.log(
        `  ❌ Could not fully release port ${port}. Will attempt to start anyway with reusePort.`,
      );
      return port;
    }
  }

  return { ensurePortAvailable };
}

module.exports = { createPortFreer };
