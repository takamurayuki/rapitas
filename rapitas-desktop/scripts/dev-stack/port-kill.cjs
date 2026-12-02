'use strict';
/**
 * port-kill
 *
 * Stops the rapitas processes holding a port.
 */
const { execSync } = require('child_process');
const { killDeadPidEstablishedPeers } = require('../dev-established-cleanup.cjs');
const { recoverGhostSocket } = require('../ghost-socket-recovery.cjs');
const devOwner = require('../dev-owner.cjs');
const portQuery = require('./port-query.cjs');

/**
 * @param {object} deps - own, sleepSync, isRapitasOwnedProcess and the ghost sweep
 *   functions / 停止の文脈・身元判定・ゴースト対策
 * @returns {object} The port stoppers / ポートの停止関数
 */
function createPortKillers(deps) {
  const { own, sleepSync, isRapitasOwnedProcess } = deps;
  const { killGhostHandleHolders, captureGhostSocketDiagnostics } = deps;
  const { forceKillPid } = deps.owner || devOwner;
  const { hasListenEntry, getListeningPids, getProcessesOnPort, isProcessRunning } =
    deps.query || portQuery;

  /**
   * CLOSE_WAIT/FIN_WAIT_2 状態のゾンビソケットを所有するプロセスを検出・強制kill する
   * IPv6ゾンビソケットが LISTENING 状態で残り続ける問題への対策
   * PowerShell の Get-NetTCPConnection を使用して状態別にソケットを検出する
   * @param {number} port
   */
  function killZombieSocketOwners(port) {
    killDeadPidEstablishedPeers(port, { isRapitasOwned: isRapitasOwnedProcess });
    try {
      // PowerShell で CLOSE_WAIT/FIN_WAIT_2/TIME_WAIT のソケット所有PIDを取得
      const psCommand = `Get-NetTCPConnection -LocalPort ${port} -ErrorAction SilentlyContinue | Where-Object { $_.State -in @('CloseWait','FinWait2','TimeWait') } | Select-Object -ExpandProperty OwningProcess -Unique`;
      const result = execSync(`powershell -NoProfile -Command "${psCommand}"`, {
        encoding: 'utf-8',
        stdio: ['pipe', 'pipe', 'pipe'],
        timeout: 10000,
      });
      const pids = result
        .trim()
        .split('\n')
        .map((line) => parseInt(line.trim()))
        .filter((pid) => pid && pid > 0);

      if (pids.length === 0) return;

      console.log(`  Found zombie socket owner(s) on port ${port}: PID ${pids.join(', ')}`);

      for (const pid of pids) {
        if (!isProcessRunning(pid)) {
          console.log(`  PID ${pid} is already dead (orphaned socket).`);
          killGhostHandleHolders(port);
          captureGhostSocketDiagnostics(port, pid);
          continue;
        }
        // Identity guard: only force-kill node/bun processes that look
        // rapitas-related. A live, unrelated process camped on this port is
        // left alone — better to warn than to kill someone else's process.
        if (!isRapitasOwnedProcess(pid)) {
          console.warn(
            `  PID ${pid} on port ${port} does not look rapitas-related (not node/bun, or no "rapitas" in its command line) — skipping kill.`,
          );
          continue;
        }
        try {
          forceKillPid(pid, own('dev-port-free', `zombie-socket-owner port ${port}`));
          console.log(`  Killed zombie socket owner PID ${pid}`);
        } catch (err) {
          const errMsg = err.message || err.stderr?.toString() || '';
          if (
            errMsg.includes('見つかりません') ||
            errMsg.includes('not found') ||
            errMsg.includes('not be found')
          ) {
            console.log(`  PID ${pid} already terminated.`);
          } else {
            console.log(`  Failed to kill PID ${pid}: ${errMsg}`);
          }
        }
      }
    } catch {
      // PowerShell が使えない or ポートにソケットがない場合は無視
    }
  }

  /**
   * 指定ポートを使用しているすべてのプロセスを確実に終了する（リトライ付き）
   * killProcessTree で取りこぼしたプロセスをポート番号から確実に回収する
   * @param {number} port
   * @param {number} maxRetries 最大リトライ回数
   */
  function forceKillAllOnPort(port, maxRetries = 5) {
    for (let attempt = 0; attempt < maxRetries; attempt++) {
      // 判定前にnetstatキャッシュが更新されるのを待つ
      if (attempt > 0) sleepSync(500);

      if (!hasListenEntry(port)) return true;

      const pids = getListeningPids(port);
      if (pids.size === 0) {
        // netstatでは見えるがプロセスは存在しない = ゾンビソケット
        console.log(`  Port ${port} shows in netstat but no active process (zombie socket).`);
        const reportedPid = [...getProcessesOnPort(port)][0] ?? null;
        if (reportedPid === null) return true;
        // NOTE: Sweep until it is really gone (ghost-socket-recovery.cjs). This
        // used to sweep once and report success, and the new backend then bound
        // beside the ghost (2026-11-20, three outages).
        const recovery = recoverGhostSocket(port, {
          isPortListening: hasListenEntry,
          liveListeningPids: getListeningPids,
          sweep: killGhostHandleHolders,
          sleep: sleepSync,
        });
        if (!recovery.cleared) captureGhostSocketDiagnostics(port, reportedPid);
        return recovery.cleared;
      }

      let killedAny = false;
      let unrelatedAny = false;
      for (const pid of pids) {
        // Identity guard: verify this is actually a rapitas node/bun process
        // before force-killing it. Ports 3000/3001 are common defaults — a
        // completely unrelated dev server could legitimately be sitting on one.
        if (!isRapitasOwnedProcess(pid)) {
          unrelatedAny = true;
          console.warn(
            `  PID ${pid} on port ${port} does not look rapitas-related (not node/bun, or no "rapitas" in its command line) — skipping kill.`,
          );
          continue;
        }
        try {
          forceKillPid(pid, own('dev-port-free', `port-owner ${port}`, { tree: true }));
          console.log(`  Killed PID ${pid} on port ${port} (attempt ${attempt + 1})`);
          killedAny = true;
        } catch (err) {
          const errMsg = err.message || err.stderr?.toString() || '';
          // 「見つかりません」は成功とみなす
          if (
            errMsg.includes('見つかりません') ||
            errMsg.includes('not found') ||
            errMsg.includes('not be found')
          ) {
            console.log(`  PID ${pid} already terminated.`);
          }
          // それ以外のエラーは無視して続行
        }
      }

      // Every occupant was identity-rejected and none could be killed: retrying
      // won't change that, so stop immediately instead of burning 5 more
      // attempts against a process we've deliberately chosen not to touch.
      if (unrelatedAny && !killedAny) {
        console.warn(
          `  Port ${port} is held by non-rapitas process(es); refusing to force-kill. Free the port manually or stop the other process.`,
        );
        return false;
      }

      // kill後にソケット解放を待つ（Windows TCPスタックがソケットを解放するまでのラグ対策）
      sleepSync(1500);
    }

    // 最終チェック: プロセスは存在しないがポートがまだ見える場合はゾンビソケット
    const finalPids = getListeningPids(port);
    if (finalPids.size === 0) {
      return true;
    }

    return !hasListenEntry(port);
  }

  return { killZombieSocketOwners, forceKillAllOnPort };
}

module.exports = { createPortKillers };
