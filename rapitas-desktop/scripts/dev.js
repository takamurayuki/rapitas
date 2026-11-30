#!/usr/bin/env node
/**
 * 開発モード用スクリプト
 * フロントエンドとバックエンドを並行して起動
 * 開発時はNext.js開発サーバー(localhost:3000)のホットリロードを使用
 *
 * ポート管理:
 *   - 起動前にポート 3001/3000 の競合を自動検出・解消
 *   - グレースフルシャットダウン → ツリーkill → 直接PID kill の三段構え
 *   - バックエンドの reusePort は意図的にOFF（index.ts参照）— 有効にすると
 *     force-killされた前任プロセスの上に新プロセスがソケットをbindしてしまい、
 *     Windowsが着信接続を生きているソケットと死んでいるソケットに分散させ、
 *     死んでいる方に回された接続がハングする(HTTP 000)問題があったため。
 *     このスクリプトの役目は「起動前にダーティなポートを確実に片付ける」こと。
 *   - バックエンド/フロントエンド双方のPID(シェルラッパー)を .data/backend.pid・
 *     .data/frontend.pid に永続化し、次回起動時に前回の異常終了(ターミナルを閉じた/
 *     クラッシュ/タスクマネージャーからの強制終了)分をポート未LISTEN状態でも
 *     確実に検出・ツリーkillする（フロントエンドはNext.js/Turbopackの子プロセスが
 *     ポートにbindしないまま生き残ることがあり、ポートベースの検出だけでは
 *     見逃していた — これが「再起動後に画面が読み込み中のまま」の実態だった）
 *   - 起動後にヘルスチェックで実際の疎通を検証し、失敗時はcleanupの徹底度を
 *     上げながら最大3回まで再試行する（黙って続行しない）
 *   - 終了時にプロセスツリーごとクリーンアップ（孤児プロセス防止）
 *   - 「ゴーストソケット」（LISTEN中だが所有プロセスが既に存在しない状態）を
 *     検出した際は、そのプロセスをkillしようがない以上アプリ側では発生を防げない
 *     ため、代わりに調査用の診断スナップショット（OS稼働時間・Docker/WSL2の
 *     状態・生のnetstat出力など）を .data/logs/ghost-socket-diagnostics.ndjson
 *     に記録する（captureGhostSocketDiagnostics参照）。発生時点でプロセスは
 *     既に消えているため、後から手動で調査しようとしても手がかりが残らない。
 *

 * オプション:
 *   --watch    バックエンドのホットリロードを有効化（デフォルト: 無効）
 *              ※ AIエージェント実行中にファイル変更すると再起動で中断される
 *   --force    エージェント実行中でも確認なしで全プロセスを強制停止してから
 *              起動する（デフォルト: エージェント実行中は安全側に倒して起動を
 *              中断する — npm run dev:force 参照）
 *   --stop     起動は行わず、rapitas関連の全プロセス(バックエンド/フロントエンド/
 *              ローカルLLMサイドカー/エージェントCLIプロセス)を強制停止して終了する
 *              （npm run stop 参照。タスクマネージャーで手動検索・終了する手間を省く）
 *              このモードでは git pull もしない（停止だけの操作で取得はしない）
 *   --no-pull  起動冒頭の git pull（fast-forward のみ）を行わない
 *              （環境変数 RAPITAS_DEV_PULL=0 でも同じ。pnpm run tauri 経由など
 *              引数を渡せない経路向け。dev-pull.cjs 参照）
 *
 * 使用例:
 *   node scripts/dev.js          # 安定モード（AIエージェント実行向け）
 *   node scripts/dev.js --watch  # ホットリロードモード（バックエンド開発向け）
 *   node scripts/dev.js --force  # エージェント実行中でも強制停止して再起動
 *   node scripts/dev.js --stop   # 起動せず全プロセスを強制停止するのみ
 *   node scripts/dev.js --no-pull  # 起動前の git pull を行わず現在のコードで起動
 */
const { spawn, execSync, execFileSync } = require('child_process');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { killDeadPidEstablishedPeers } = require('./dev-established-cleanup.cjs');
const { waitForFrontendReady, DEFAULT_TIMEOUT_MS } = require('./wait-for-frontend-ready.cjs');
const { createDevSessionLog } = require('./dev-session-log.cjs');
const { nextLiveness, initialLiveness, LIVENESS_DEFAULTS } = require('./frontend-liveness.cjs');
const { classifyOccupancy, describePortConflict } = require('./port-ownership.cjs');
const {
  GHOST_HOLDER_NAMES,
  recoverGhostSocket,
  backendHandleAfterStop,
  backendStartRetryPlan,
} = require('./ghost-socket-recovery.cjs');
const { findOrphanWorktreeTrees } = require('./orphan-worktree-trees.cjs');
// NOTE: Every force-kill below goes through the identity-verified kill (task 1575).
const devOwner = require('./dev-owner.cjs');
const { forceKillPid, killRow, queryWin32Processes, killProcessTree: killChildTree } = devOwner;
// Only the restart, exit cleanup and port-freeing paths may stop our own backend.
const OWN_BACKEND = devOwner.ALLOW_OWN_BACKEND;
const own = (source, reason, extra) => ({ source, backendPolicy: OWN_BACKEND, reason, ...extra });
const { maybeRebuildTauri } = require('./tauri-rebuild.cjs');
const { syncForLaunch } = require('./dep-sync.cjs');
const { pullOnLaunch, describePull, isPullEnabled, recordPullOnLaunch } = require('./dev-pull.cjs');
// ─── セッションログ ───
// NOTE: dev.js の出力は起動したターミナルにしか残らない。2026-10-31、dev.js が
// 消えたせいで backend の exit 75 自己再起動を拾う相手が居らず両サーバーが停止し、
// backend 側の pino ログには pid の連鎖(41840 → 15896 → 17184)とその後の「4つ目が
// 無い」事実だけが残り、dev.js がなぜ死んだかはディスク上のどこにも無かった。
// console をここで tee してから以降の全出力をファイルにも残す。
const devSessionLog = createDevSessionLog();
devSessionLog.wrapConsole(console);
devSessionLog.appendDevEvent('dev_start', {
  argv: process.argv.slice(2),
  node: process.version,
  cwd: process.cwd(),
});
// A hard kill (taskkill /F) runs no handler, so no exit event is ever written
// for it. A last heartbeat with nothing after it is the only thing that tells
// "killed" apart from "stopped cleanly". Unref'd, so it cannot hold dev.js open.
devSessionLog.startHeartbeat();

const BACKEND_PORT = 3001;
const FRONTEND_PORT = 3000;
/**
 * Ceiling on waiting for the frontend to serve its first page. Overridable
 * because the first compile scales with the machine; exceeding it only changes
 * the message, never whether startup continues.
 */
const FRONTEND_READY_TIMEOUT_MS = Number(
  process.env.RAPITAS_FRONTEND_READY_TIMEOUT_MS || DEFAULT_TIMEOUT_MS,
);
// Local LLM sidecar (llama-server). Reclaimed on every (re)start so orphaned
// instances from a previous run don't accumulate and peg the CPU.
const LLAMA_SERVER_PORT = 8922;

// ─── 軽量ロガー ───
// dev.js はバックエンドのpinoロガー(prisma等の重い依存)を起動前に使えない
// スタンドアロンスクリプトのため、タイムスタンプ+レベル付きの薄い自作
// wrapperを用意する。既存の大量の console.log 呼び出しはそのまま残し、
// PIDファイル管理・起動ヘルスチェック再試行まわりの新規ログだけをこちらに
// 統一する（ファイル全体の置き換えは別スコープ）。
function logTimestamp() {
  return new Date().toISOString().replace('T', ' ').replace('Z', '');
}
const log = {
  info: (msg) => console.log(`[${logTimestamp()}] INFO  ${msg}`),
  warn: (msg) => console.warn(`[${logTimestamp()}] WARN  ${msg}`),
  error: (msg) => console.error(`[${logTimestamp()}] ERROR ${msg}`),
};

// ─── ユーティリティ ───

/**
 * 同期的にスリープする（Windowsの timeout コマンドは不安定なため自前実装）
 * @param {number} ms ミリ秒
 */
function sleepSync(ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    // busy wait（短時間のスリープ用途のみ）
  }
}

// ─── ポート管理ユーティリティ ───

/**
 * netstat でポートが LISTEN 状態のプロセスが存在するかチェック
 */
function isPortListening(port) {
  try {
    const result = execSync(`netstat -aon | findstr ":${port} " | findstr "LISTEN"`, {
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    return result.trim().length > 0;
  } catch {
    return false;
  }
}

/**
 * LISTEN状態のプロセスのPIDを取得する（有効なPID > 0のみ）
 * @returns {Set<number>} LISTEN状態のPIDセット
 */
function getListeningPids(port) {
  const pids = new Set();
  try {
    const result = execSync(`netstat -aon | findstr ":${port} " | findstr "LISTEN"`, {
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    for (const line of result.trim().split('\n')) {
      const parts = line.trim().split(/\s+/);
      const pid = parseInt(parts[parts.length - 1]);
      // netstatに表示されていても実際に存在しないプロセス（ゾンビ）は除外
      if (pid && pid > 0 && isProcessRunning(pid)) {
        pids.add(pid);
      }
    }
  } catch {
    // findstr でヒットしなければ空
  }
  return pids;
}

/**
 * プロセスが実際に存在するかチェックする
 * @param {number} pid
 * @returns {boolean}
 */
function isProcessRunning(pid) {
  try {
    const result = execSync(`tasklist /FI "PID eq ${pid}" /NH`, {
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    // 「情報: 指定された条件に一致するタスクは実行されていません。」または英語版
    if (result.includes('INFO:') || result.includes('No tasks') || result.includes('情報:')) {
      return false;
    }
    return result.includes(String(pid));
  } catch {
    return false;
  }
}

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
 * 指定ポートを使用しているすべてのプロセスのPIDを取得する
 * LISTEN状態だけでなく、ESTABLISHED/TIME_WAIT等も含めて検出する
 * @param {number} port
 * @returns {Set<number>} PIDのセット
 */
function getProcessesOnPort(port) {
  const pids = new Set();
  try {
    const result = execSync(`netstat -aon | findstr ":${port} "`, {
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    for (const line of result.trim().split('\n')) {
      const parts = line.trim().split(/\s+/);
      const pid = parseInt(parts[parts.length - 1]);
      if (pid && pid > 0) pids.add(pid);
    }
  } catch {
    // netstat でヒットしなければ空
  }
  return pids;
}

/**
 * ポートが解放されるまでポーリングで待機する
 */
function waitForPortRelease(port, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    const startTime = Date.now();
    function check() {
      if (!isPortListening(port)) {
        resolve();
      } else if (Date.now() - startTime > timeoutMs) {
        reject(new Error(`Port ${port} still occupied`));
      } else {
        setTimeout(check, 500);
      }
    }
    check();
  });
}

/**
 * バックエンド起動後にヘルスチェックを行い、実際にリクエストが処理できるか確認する
 * ゾンビソケットが残っていて接続が死んだソケットにルーティングされる場合を検出する
 * @param {number} port
 * @param {number} timeoutMs タイムアウト（ミリ秒）
 * @returns {Promise<boolean>} バックエンドが応答したか
 */
async function waitForBackendReady(port, timeoutMs = 30000) {
  const http = require('http');
  const startTime = Date.now();
  const pollInterval = 500;

  // Brief grace before the first poll so we don't race the listener opening.
  // Polling fails fast (ECONNREFUSED) on a miss, so readiness is detected as
  // soon as the backend is up — no fixed 2s floor on every start.
  await new Promise((resolve) => setTimeout(resolve, 300));

  while (Date.now() - startTime < timeoutMs) {
    try {
      const ok = await new Promise((resolve) => {
        const req = http.get(
          {
            hostname: '127.0.0.1', // IPv4明示（IPv6ゾンビソケット回避）
            port: port,
            path: '/tasks?limit=1',
            timeout: 5000,
          },
          (res) => {
            let body = '';
            res.on('data', (chunk) => {
              body += chunk;
            });
            res.on('end', () => {
              resolve(res.statusCode >= 200 && res.statusCode < 500);
            });
          },
        );
        req.on('error', () => resolve(false));
        req.on('timeout', () => {
          req.destroy();
          resolve(false);
        });
      });
      if (ok) {
        console.log(`  ✅ Backend health check passed (http://127.0.0.1:${port}/tasks)`);
        return true;
      }
    } catch {
      // リトライ
    }
    await new Promise((resolve) => setTimeout(resolve, pollInterval));
  }

  console.log(`  ⚠️  Backend health check timed out after ${timeoutMs / 1000}s`);
  return false;
}

/**
 * curl を使用して同期的にグレースフルシャットダウンを要求する
 * cleanupSync（同期的なクリーンアップ）から呼び出すために使用
 * @param {number} port
 * @returns {boolean} リクエストが成功したか
 */
function tryGracefulShutdownSync(port) {
  try {
    execSync(
      `curl -s -X POST -H "Content-Type: application/json" --connect-timeout 2 --max-time 3 http://localhost:${port}/agents/shutdown`,
      { stdio: 'pipe', timeout: 5000 },
    );
    console.log(`  Graceful shutdown requested on port ${port} via curl.`);
    return true;
  } catch {
    // curl が使えないか、リクエストが失敗した場合はNode.js one-linerを試行
    try {
      execSync(
        `node -e "const h=require('http');const r=h.request({hostname:'127.0.0.1',port:${port},path:'/agents/shutdown',method:'POST',headers:{'Content-Type':'application/json'},timeout:3000},()=>process.exit(0));r.on('error',()=>process.exit(0));r.on('timeout',()=>{r.destroy();process.exit(0)});r.end()"`,
        { stdio: 'pipe', timeout: 5000 },
      );
      console.log(`  Graceful shutdown requested on port ${port} via node.`);
      return true;
    } catch {
      return false;
    }
  }
}

/**
 * HTTPリクエスト（非同期）でバックエンドのグレースフルシャットダウンを試行する
 * ensurePortAvailable（非同期なポート確保）から呼び出すために使用
 */
async function tryGracefulShutdownViaHttp(port) {
  try {
    const http = require('http');
    await new Promise((resolve, reject) => {
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port: port,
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
            console.log(
              `  Graceful shutdown requested on port ${port} (status: ${res.statusCode})`,
            );
            resolve(data);
          });
          res.on('error', () => resolve(data)); // レスポンスエラーは無視
        },
      );
      req.on('error', reject);
      req.on('timeout', () => {
        req.destroy();
        reject(new Error('timeout'));
      });
      req.end();
    });
    return true;
  } catch {
    return false;
  }
}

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

  if (!isPortListening(port)) return port;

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
  if (port === BACKEND_PORT && isPortListening(port)) {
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
      preserveRunningServers = true;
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

    if (!isPortListening(port)) {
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

// ─── プロセス管理ユーティリティ ───

// NOTE: queryWin32Processes moved to dev-owner.cjs; its rows now carry Birth.

// Ports a ghost-socket diagnostic snapshot has already been captured for in
// THIS dev.js run — avoids writing a near-duplicate entry every time a retry
// loop re-detects the same still-unresolved ghost.
const ghostSocketCapturedPorts = new Set();

/**
 * Kill orphaned handle-holders that keep a DEAD backend's sockets alive.
 *
 * 実証済みの因果 (2026-08-29..09-05, 5+ 事例): dev-restart で旧バックエンドが
 * 死んでも、その存命中に spawn された子（検証ゲートの tsc/vitest、runtime-smoke
 * のブラウザ、bash 由来の tail/find など）が継承した listen ソケットのハンドルを
 * 持ったまま孤児化すると、カーネルは LISTEN を死んだ PID 名義で生かし続け、
 * 新バックエンドへの接続が奪われて全 UI が永久ロードになる。保持者を kill
 * すれば即座に解消する（OS再起動は不要）— このヘルパーはその手動手順の自動化。
 *
 * 安全弁: 「親PIDが消滅」かつ「名前が既知の使い捨てヘルパー」だけを対象にし、
 * 対話型 claude・バックエンド系 bun (dev:stable / index.ts / agent-worker) は
 * コマンドラインで除外する。
 *
 * @param {number} port - The port whose ghost LISTEN triggered this sweep.
 */
function killGhostHandleHolders(port) {
  // A worktree dev stack can hold the handle with a live parent of its own,
  // which the name-and-orphan rule below never matches (task 514, 2026-11-20).
  const trees = killOrphanWorktreeTrees();
  if (trees > 0) console.log(`  🧹 Killed ${trees} orphaned worktree tree(s) for port ${port}`);
  const script = `
$live = @{}
Get-CimInstance Win32_Process | ForEach-Object { $live[$_.ProcessId] = $_ }
$killed = @()
foreach ($p in $live.Values) {
  if ($p.SessionId -eq 0) { continue }
  if ($live.ContainsKey($p.ParentProcessId)) { continue }
  if ($p.Name -notmatch '${GHOST_HOLDER_NAMES.source}') { continue }
  $cl = "$($p.CommandLine)"
  if ($p.Name -eq 'claude.exe' -and $cl -notmatch '--print') { continue }
  if ($p.Name -eq 'bun.exe' -and ($cl -match 'dev:stable|index\.ts|agent-worker')) { continue }
  if ($p.Name -match 'msedge' -and $cl -notmatch 'rapitas|--headless|smoke') { continue }
  $b = ''; if ($p.CreationDate) { $t = $p.CreationDate.ToUniversalTime().Ticks; $t -= $t % 10; $b = [string]$t }
  $killed += "$($p.Name):$($p.ProcessId):$b"
}
$killed -join ','
`.trim();
  try {
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    const out = execFileSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
      { encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'], timeout: 20000 },
    );
    const killed = [];
    for (const item of (out || '').trim().split(',').filter(Boolean)) {
      const [Name, pid, Birth] = item.split(':');
      try {
        killRow({ ProcessId: Number(pid), Name, Birth }, { source: 'dev:ghost-holder' });
        killed.push(`${Name}:${pid}`);
      } catch {}
    }
    if (killed.length) {
      console.log(`  🧹 Killed ghost handle holder(s) for port ${port}: ${killed.join(',')}`);
    } else {
      console.log(`  🧹 Ghost sweep for port ${port}: no orphan holders matched.`);
    }
  } catch (err) {
    console.warn(`  Ghost handle-holder sweep failed: ${err && err.message ? err.message : err}`);
  }
}

/**
 * Best-effort, read-only diagnostic snapshot for a confirmed "ghost socket"
 * (a LISTEN entry whose owning PID no longer exists — `isPortListening()`
 * true but `getListeningPids()` empty). No app-level fix can make this go
 * away (the owning process is already gone; there's nothing left to kill),
 * and it has previously only cleared via a full OS restart. Rather than
 * lose the chance to investigate WHY once the incident is over, this
 * captures everything that's plausibly relevant — OS uptime (does it
 * correlate with how long the machine has been up without a reboot?),
 * whether Docker Desktop/WSL2/Hyper-V networking is active (their virtual
 * switches/NAT layers are a common source of exactly this kind of socket
 * confusion), antivirus presence, and the raw netstat/Get-NetTCPConnection
 * state — to a log file that survives the process dying, so a later
 * investigation isn't limited to whatever happened to still be on screen.
 *
 * @param {number} port
 * @param {number} deadPid - The PID netstat/Get-NetTCPConnection still reports as the (no-longer-existing) owner.
 */
function captureGhostSocketDiagnostics(port, deadPid) {
  if (ghostSocketCapturedPorts.has(port)) return;
  ghostSocketCapturedPorts.add(port);

  // One PowerShell script gathering every signal in a single process spawn
  // (each of these individually is cheap, but this only runs on a rare,
  // already-broken-startup path, so a few extra hundred ms here is a
  // reasonable trade for not needing a second round-trip). Every step is
  // individually try/catch'd so one missing module (e.g. Hyper-V not
  // installed) doesn't blank out the rest of the snapshot.
  const script = `
$result = [ordered]@{}
try { $result.netTcpConnections = Get-NetTCPConnection -LocalPort ${port} -ErrorAction Stop | Select-Object LocalPort,State,OwningProcess,CreationTime } catch { $result.netTcpConnectionsError = "$_" }
try { $result.rawNetstat = (netstat -ano | Select-String ":${port} ") -join "\`n" } catch { $result.rawNetstatError = "$_" }
try { $os = Get-CimInstance Win32_OperatingSystem; $result.lastBootUpTime = $os.LastBootUpTime; $result.uptimeHours = [math]::Round(((Get-Date) - $os.LastBootUpTime).TotalHours, 1) } catch { $result.osInfoError = "$_" }
try { $result.dockerProcesses = Get-Process -Name 'Docker Desktop','com.docker.backend','com.docker.service','vpnkit' -ErrorAction SilentlyContinue | Select-Object Name,Id } catch { $result.dockerProcessesError = "$_" }
try { $result.wslVmProcesses = Get-Process -Name 'vmmem','vmmemWSL' -ErrorAction SilentlyContinue | Select-Object Name,Id } catch { $result.wslVmProcessesError = "$_" }
try { $result.hyperVSwitches = Get-VMSwitch -ErrorAction Stop | Select-Object Name,SwitchType } catch { $result.hyperVSwitchesError = "$_" }
try { $result.antivirus = Get-CimInstance -Namespace 'root/SecurityCenter2' -ClassName AntivirusProduct -ErrorAction Stop | Select-Object displayName } catch { $result.antivirusError = "$_" }
try { $result.totalTcpConnections = (Get-NetTCPConnection -ErrorAction Stop | Measure-Object).Count } catch { $result.totalTcpConnectionsError = "$_" }
$result | ConvertTo-Json -Compress -Depth 4
`.trim();

  let snapshot = null;
  try {
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    const out = execFileSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
      { encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'], timeout: 15000 },
    );
    snapshot = JSON.parse((out || '{}').trim() || '{}');
  } catch (err) {
    snapshot = { captureError: err && err.message ? err.message : String(err) };
  }

  const entry = {
    timestamp: new Date().toISOString(),
    port,
    deadPid,
    ...snapshot,
  };

  try {
    fs.mkdirSync(path.dirname(GHOST_SOCKET_LOG_FILE), { recursive: true });
    fs.appendFileSync(GHOST_SOCKET_LOG_FILE, `${JSON.stringify(entry)}\n`);
    log.warn(
      `Ghost socket on port ${port} (dead PID ${deadPid}) — diagnostic snapshot appended to ${GHOST_SOCKET_LOG_FILE}`,
    );
  } catch (err) {
    log.warn(`Ghost socket diagnostics captured but could not be written to disk: ${err.message}`);
  }
}

/**
 * ポートkill前のPID身元確認ガード (Windows専用)。
 *
 * forceKillAllOnPort / killZombieSocketOwners は元々「3000/3001でLISTENしている
 * ものは何であれ kill」していた。開発機で別アプリが偶然同じポートを使っている
 * ケースや、Windowsがポートを別プロセスに再割当てした直後のタイミングでは、
 * rapitas と無関係なプロセスを巻き込んで強制終了しかねない。
 *
 * killStrayBunProcesses() が既に使っている「rapitas を含む CommandLine /
 * ExecutablePath」ヒューリスティックを、kill 対象の識別にも適用する。
 * 対象は rapitas が実際に spawn する既知のプロセス種別
 * (node.exe / bun.exe、および local-LLM サイドカーの llama-server.exe — 通常
 * `~/.rapitas/bin/llama-server.exe` に自動ダウンロードされ、8922番ポートの
 * 回収で forceKillAllOnPort から呼ばれる) に限定する。それ以外、または
 * rapitas 関連と判定できないプロセスは対象外とし、呼び出し側は kill を
 * スキップして警告するだけに留める（オーファンな rapitas ソケット自体の
 * 回収ロジックは変更しない — そこではそもそも生存プロセスが存在しないため、
 * この関数は呼ばれない）。
 *
 * @param {number} pid
 * @returns {boolean} 既知のrapitas管理プロセスかつ rapitas 関連と判定できれば true
 */
/**
 * Walk up the parent-process chain from `pid` (inclusive), checking whether
 * it or any ancestor (up to `maxDepth` hops) matches a PID in `rootPids`.
 *
 * Needed because `backend`/`frontend` are spawned with `shell: true` and a
 * bare relative command (`bun run dev:stable`, `pnpm run dev`), so the
 * actual long-lived bun.exe/node.exe descendant sits several process-tree
 * levels below the immediately-tracked PID (cmd.exe → bun.exe(run) →
 * bun.exe(index.ts), or pnpm → cmd.exe → node(next) → node(next-server)).
 *
 * @param {number} pid
 * @param {number[]} rootPids
 * @param {number} maxDepth
 * @returns {boolean}
 */
function isDescendantOfAny(pid, rootPids, maxDepth = 8) {
  let current = pid;
  for (let i = 0; i < maxDepth; i++) {
    if (rootPids.includes(current)) return true;
    const procs = queryWin32Processes(`ProcessId=${current}`);
    if (procs.length === 0) return false;
    const parentPid = Number(procs[0].ParentProcessId);
    if (!Number.isInteger(parentPid) || parentPid <= 0 || parentPid === current) return false;
    current = parentPid;
  }
  return false;
}

function isRapitasOwnedProcess(pid) {
  if (process.platform !== 'win32') {
    // POSIX 経路 (killStrayBunPosix 等) は ps + grep で既に rapitas スコープ
    // 済みのコマンドラインしか対象にしていないため、ここでは常に true でよい。
    return true;
  }
  // Fast, reliable path first: a descendant of THIS dev.js instance's own
  // currently-tracked backend/frontend is unambiguously rapitas-owned,
  // regardless of what its own CommandLine looks like. Without this, the
  // CommandLine/ExecutablePath heuristic below produces a false negative on
  // exactly the process a health-check retry most needs to be able to kill
  // — the backend it JUST started itself: bun.exe resolves to
  // `C:\Users\<user>\.bun\bin\bun.exe` (no "rapitas" in the path) and is
  // invoked as the bare command `bun index.ts` (no "rapitas" in the visible
  // CommandLine either), so the string match below always misses it. This
  // false negative made `forceKillAllOnPort` refuse to kill a stuck-but-
  // unresponsive backend during retry, permanently wedging the startup
  // (confirmed live: retry attempt 2/2 logged "does not look rapitas-
  // related... refusing to force-kill" for the backend's own bun.exe PID).
  const knownRootPids = [backend && backend.pid, frontend && frontend.pid].filter(
    (p) => typeof p === 'number',
  );
  if (knownRootPids.length > 0 && isDescendantOfAny(pid, knownRootPids)) {
    return true;
  }
  const procs = queryWin32Processes(`ProcessId=${pid}`);
  if (procs.length === 0) {
    // CIM から消えている = 既にプロセスが存在しない。identity 不明として false
    // を返す（呼び出し側は isProcessRunning() で生死を別途判定済み）。
    return false;
  }
  const proc = procs[0];
  const name = (proc.Name || '').toLowerCase();
  const KNOWN_RAPITAS_PROCESS_NAMES = ['node.exe', 'bun.exe', 'llama-server.exe'];
  if (!KNOWN_RAPITAS_PROCESS_NAMES.includes(name)) return false;
  const inspectable = `${proc.CommandLine || ''} ${proc.ExecutablePath || ''}`;
  if (/rapitas[-_/\\]/i.test(inspectable)) return true;
  // A server an AGENT started is rapitas-owned work even when nothing in its
  // own command line says so. 2026-10-10: a verification agent started a
  // generated project's server as `node dist/index.js` — no "rapitas" anywhere,
  // so this returned false and forceKillAllOnPort refused to reclaim port 3001
  // from it. That survivor held the backend's inherited LISTEN handle and kept a
  // ghost socket alive for 16 hours. A user's own dev server on 3001 is NOT a
  // descendant of an agent shell, so this stays narrow.
  return hasAgentShellAncestor(pid);
}

/**
 * Whether `pid` descends from a Claude agent shell (or a non-interactive agent
 * CLI invocation), which makes it rapitas-spawned work regardless of its own
 * command line.
 *
 * @param {number} pid
 * @param {number} maxDepth
 * @returns {boolean}
 */
function hasAgentShellAncestor(pid, maxDepth = 10) {
  // `--print` / stream-json marks a MACHINE invocation; an interactive session
  // has neither, and must never be treated as a killable ancestor chain.
  const AGENT_SHELL =
    /[\\/]\.claude[\\/]shell-snapshots[\\/]|--print\b|--output-format[= ]stream-json/i;
  let current = pid;
  for (let i = 0; i < maxDepth; i++) {
    const procs = queryWin32Processes(`ProcessId=${current}`);
    if (procs.length === 0) return false;
    const proc = procs[0];
    if (i > 0 && AGENT_SHELL.test(`${proc.CommandLine || ''}`)) return true;
    const parentPid = Number(proc.ParentProcessId);
    if (!Number.isInteger(parentPid) || parentPid <= 0 || parentPid === current) return false;
    current = parentPid;
  }
  return false;
}

/**
 * プロセスツリーごとクリーンに終了させる。
 * NOTE: 本体は dev-owner.cjs（task 1575）。spawn 時刻の幅で PID がまだ自分の子か
 * 確かめ、起動時刻の順に木を辿る。確かめられなければ子のハンドルで止める。
 */
function killProcessTree(childProcess, source = 'dev:child-tree', backendPolicy) {
  killChildTree(childProcess, { source, backendPolicy });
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

    if (!isPortListening(port)) return true;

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
        isPortListening,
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

  return !isPortListening(port);
}

/**
 * バックエンドプロセスが終了するまで待機する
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

// ─── メイン処理 ───

const args = process.argv.slice(2);
const useWatch = args.includes('--watch');
// --stop implies --force (an explicit stop-only invocation is unambiguous
// intent — no reason to also require --force alongside it).
const stopOnly = args.includes('--stop');
const forceStop = args.includes('--force') || stopOnly;

const FRONTEND_DIR = path.resolve(__dirname, '../../rapitas-frontend');
const BACKEND_DIR = path.resolve(__dirname, '../../rapitas-backend');
// Repo root (the PRIMARY git checkout). The dev backend runs whatever branch
// this is on — see ensurePrimaryBranch().
const REPO_ROOT = path.resolve(__dirname, '../..');
const DESKTOP_DATA_DIR = path.resolve(__dirname, '..', '.data');
const DESKTOP_DB_PATH = path.join(DESKTOP_DATA_DIR, 'rapitas-dev.db');
const BINARIES_DIR = path.resolve(__dirname, '../src-tauri/binaries');
const AGENT_PID_DIR = path.join(BACKEND_DIR, '.agent-pids');
// One JSON line per confirmed "ghost socket" incident (a LISTEN entry with no
// living owning process) — captured for later root-cause investigation,
// since the live process is already gone by the time a human looks at it.
// See captureGhostSocketDiagnostics().
const GHOST_SOCKET_LOG_FILE = path.join(
  DESKTOP_DATA_DIR,
  'logs',
  'ghost-socket-diagnostics.ndjson',
);
// Persists the backend shell-wrapper PID (spawn uses shell:true, so this is
// cmd.exe's PID, not bun.exe's — killProcessTree already tree-kills through
// that layer) across dev.js invocations. Lets the NEXT startup find and
// clean up a backend left running by a PREVIOUS dev.js that exited without
// running its shutdown handlers (terminal closed, crash, Task Manager kill),
// instead of relying purely on port/netstat heuristics that can't tell a
// live backend apart from a truly ownerless ghost socket.
const BACKEND_PID_FILE = path.join(DESKTOP_DATA_DIR, 'backend.pid');
// Same idea for the frontend (pnpm → node → Next.js/Turbopack tree). Without
// this, a frontend left running by a previous dev.js that didn't go through
// its shutdown handlers is only found if it's still LISTENING on port 3000 —
// a Turbopack/webpack compiler child that outlives its parent without ever
// binding to the port itself was invisible to every port-based check, so it
// silently survived every restart, piling up and fighting the new frontend
// over the same `.next` build cache (the exact class of hang already known
// from preview-session-manager.ts's abandoned `next dev` processes).
const FRONTEND_PID_FILE = path.join(DESKTOP_DATA_DIR, 'frontend.pid');

/**
 * 残留 bun プロセスを安全に kill する。
 *
 * 必要性: dev サーバの異常終了や Tauri restart で bun.exe が orphan として残ると、
 * `generated/prisma-sqlite/query_engine-windows.dll.node` を握ったままになり、
 * 次回の `prisma generate` が EPERM (rename failed) で落ちる。
 *
 * 安全策:
 *   - 全 bun を無差別に kill しない。**rapitas-* ディレクトリ配下のものだけ** に絞る。
 *   - Windows: Get-CimInstance (Win32_Process) で CommandLine + ExecutablePath を取得し "rapitas" を含むものだけ kill。
 *   - macOS/Linux: ps -eo pid,args | grep -i rapitas で同等処理。
 *   - kill 後に 500ms 待機して OS のファイルハンドル解放を確実にする。
 *
 * @returns 強制終了したプロセス数
 */
function killStrayBunProcesses() {
  console.log('\nKilling stray bun processes (rapitas-scoped)...');
  const killed = process.platform === 'win32' ? killStrayBunWindows() : killStrayBunPosix();
  if (killed > 0) {
    // OS がファイルロックを解放するまで少し待つ。これがないと直後の
    // prisma generate で EPERM が発生する。
    const waitMs = 700;
    console.log(`  Waiting ${waitMs}ms for OS to release file handles...`);
    const until = Date.now() + waitMs;
    // 同期 sleep（スクリプトの直列性を維持）
    while (Date.now() < until) {
      // busy wait: 短時間なので問題なし
    }
  }
  return killed;
}

function killStrayBunWindows() {
  const procs = queryWin32Processes("Name='bun.exe'");
  let killed = 0;
  for (const proc of procs) {
    const pid = Number(proc.ProcessId);
    if (!Number.isInteger(pid)) continue;
    // rapitas-backend / rapitas-desktop / rapitas-frontend いずれかを含むもののみ対象。
    // CommandLine が取れない場合は ExecutablePath で代替判定する。
    const inspectable = `${proc.CommandLine || ''} ${proc.ExecutablePath || ''}`;
    if (!/rapitas[-_/\\]/i.test(inspectable)) continue;
    try {
      killRow(proc, own('dev-restart-backend', 'stray-bun', { tree: true }));
      console.log(`  Killed bun PID ${pid} (rapitas-related)`);
      killed++;
    } catch (err) {
      // 既に死んでいるケース等は無視
      const msg = err.stderr ? err.stderr.toString() : err.message || '';
      if (!/not found|見つかりません/i.test(msg)) {
        console.warn(`  Failed to kill PID ${pid}: ${msg.trim()}`);
      }
    }
  }
  if (killed === 0) console.log('  No stray bun processes found.');
  return killed;
}

function killStrayBunPosix() {
  let stdout = '';
  try {
    stdout = execSync('ps -eo pid,args', {
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'ignore'],
    });
  } catch (err) {
    console.warn(`  Could not list processes: ${err.message}`);
    return 0;
  }
  const selectedAt = Date.now();
  const targets = stdout.split('\n').filter((l) => /\bbun\b/.test(l) && /rapitas[-_/\\]/i.test(l));
  let killed = 0;
  for (const line of targets) {
    const m = line.trim().match(/^(\d+)\s+/);
    if (!m) continue;
    const pid = parseInt(m[1], 10);
    try {
      forceKillPid(pid, own('dev-restart-backend', 'stray-bun', { selectedAt }));
      console.log(`  Killed bun PID ${pid} (rapitas-related)`);
      killed++;
    } catch (err) {
      if (!/not found/.test(err.message)) {
        console.warn(`  Failed to kill PID ${pid}: ${err.message}`);
      }
    }
  }
  if (killed === 0) console.log('  No stray bun processes found.');
  return killed;
}

/**
 * 残留 playwright-worker.mjs プロセス（+ その配下のブラウザ）を安全に kill する。
 *
 * 必要性: プレビュー機能はBunからPlaywrightのCDPハンドシェイクが完了しない
 * 問題を回避するため、実ブラウザ操作を node で spawn する
 * playwright-worker.mjs の子プロセスに切り出している(services/agents/
 * verification/runtime-smoke/playwright-worker.mjs)。バックエンドの
 * gracefulShutdown はプレビューセッションを閉じてからこのワーカーを終了する
 * ようになったが、クラッシュ終了や強制kill時はそのフックを経由しないため
 * ワーカー(と配下のヘッドレスブラウザ)が孤児化しうる。restartBackend の
 * たびにこれを一掃し、再起動後に古いワーカー/ブラウザへ迷い込む余地を無くす。
 *
 * "playwright-worker.mjs" というコマンドライン文字列は他のどのrapitas
 * プロセス(frontend/backend/dev.js自身)にも現れないため、frontend/backendを
 * 誤って巻き込む心配がない、極めて狭い一致条件。
 *
 * @returns 強制終了したプロセス数
 */
function killStrayPlaywrightWorkers() {
  console.log('\nKilling stray playwright-worker processes...');
  const killed =
    process.platform === 'win32'
      ? killStrayPlaywrightWorkersWindows()
      : killStrayPlaywrightWorkersPosix();
  if (killed === 0) console.log('  No stray playwright-worker processes found.');
  return killed;
}

function killStrayPlaywrightWorkersWindows() {
  const procs = queryWin32Processes("Name='node.exe'");
  let killed = 0;
  for (const proc of procs) {
    const pid = Number(proc.ProcessId);
    if (!Number.isInteger(pid)) continue;
    const inspectable = `${proc.CommandLine || ''} ${proc.ExecutablePath || ''}`;
    if (!/playwright-worker\.mjs/i.test(inspectable)) continue;
    try {
      killRow(proc, { source: 'dev:stray-playwright', tree: true });
      console.log(`  Killed playwright-worker PID ${pid}`);
      killed++;
    } catch (err) {
      const msg = err.stderr ? err.stderr.toString() : err.message || '';
      if (!/not found|見つかりません/i.test(msg)) {
        console.warn(`  Failed to kill PID ${pid}: ${msg.trim()}`);
      }
    }
  }
  return killed;
}

function killStrayPlaywrightWorkersPosix() {
  let stdout = '';
  try {
    stdout = execSync('ps -eo pid,args', {
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'ignore'],
    });
  } catch (err) {
    console.warn(`  Could not list processes: ${err.message}`);
    return 0;
  }
  const selectedAt = Date.now();
  const targets = stdout.split('\n').filter((l) => /playwright-worker\.mjs/i.test(l));
  let killed = 0;
  for (const line of targets) {
    const m = line.trim().match(/^(\d+)\s+/);
    if (!m) continue;
    const pid = parseInt(m[1], 10);
    try {
      forceKillPid(pid, { source: 'dev:stray-playwright', selectedAt });
      console.log(`  Killed playwright-worker PID ${pid}`);
      killed++;
    } catch (err) {
      if (!/not found/.test(err.message)) {
        console.warn(`  Failed to kill PID ${pid}: ${err.message}`);
      }
    }
  }
  return killed;
}

/**
 * バックエンドが spawn した補助プロセスのうち、既存スイープ(rapitas 一致の bun /
 * playwright-worker.mjs)が拾えない4種の残骸を掃除する:
 *   1. whisper-daemon.mjs — バックエンド専属の音声デーモン(node)。
 *   2. 親ワーカー死亡後に孤児化した Playwright 管理ブラウザ(ms-playwright を
 *      コマンドラインに含む) — 親チェーンが切れているため既存の taskkill /T
 *      では構造的に到達できない(worktree の vite リークと同型)。
 *   3. smoke/preview が worktree 内で起動した dev サーバーチェーンの残骸
 *      (.worktrees をパスに含み、かつ親プロセスが既に死んでいるもの)。
 *   4. 孤児化した非対話 CLI エージェント呼び出し(claude/codex/gemini を
 *      `--print` / `--output-format stream-json` 付きで起動したもの — 批評・
 *       回顧・intake等の補助AI呼び出しと各フェーズのエージェント実行)。
 *      2026-08-12 実測: バックエンド自己再起動のアイドル判定は AgentExecution
 *      しか見ないため、補助AI呼び出し(claude --print)の実行中に再起動が発火
 *      しうる。旧バックエンドの死後もこの子が生き残り、継承した 3001 の
 *      LISTEN ハンドルを保持してゴースト化した(PID 4344)。対話セッション
 *      (--print なし)は絶対に対象にしない。
 *
 * 重要性: これらは旧バックエンドの子孫として 3001 の LISTEN ハンドルを
 * 継承している可能性があり、1つでも生き残ると「死んだPID名義のゴースト
 * LISTEN」がカーネルに残存して新旧二重LISTENになり、新バックエンドへの
 * 接続が確率的に死側へ吸われる(2026-08-06/07 に2例実測)。バックエンドを
 * 止める/入れ替えるときは、その子孫ツリーを必ず全滅させるのが原則。
 *
 * 安全性: 2/3 は「親が死んでいる」ことを条件にするため、ユーザーが自分の
 * シェルから worktree 内で起動した開発プロセス(親=シェルが生存)は対象外。
 *
 * @returns 強制終了したプロセス数
 */
function killStrayBackendHelpers() {
  console.log(
    '\nKilling stray backend helper processes (whisper / orphaned browsers / worktree chains)...',
  );
  const killed =
    process.platform === 'win32'
      ? killStrayBackendHelpersWindows()
      : killStrayBackendHelpersPosix();
  if (killed === 0) console.log('  No stray backend helper processes found.');
  return killed;
}

/**
 * Kill orphaned process trees that run a task-worktree program
 * (orphan-worktree-trees.cjs). The per-process rule in
 * killStrayBackendHelpersWindows missed trendline task 514's dev stack: its
 * orphaned root had no .worktrees in its command line, and its worktree
 * programs had a live parent. It held :3001 as a ghost socket until it was
 * killed by hand (2026-11-20).
 *
 * @param {Array<object>} [snapshot] - Win32_Process rows, when the caller has them / 取得済みのプロセス一覧
 * @returns {number} Trees killed / 止めた木の数
 */
function killOrphanWorktreeTrees(snapshot) {
  if (process.platform !== 'win32') return 0;
  const all = snapshot || queryWin32Processes('ProcessId > 4');
  const keep = new Set([process.pid]);
  if (backend && backend.pid) keep.add(backend.pid);
  let killed = 0;
  for (const root of findOrphanWorktreeTrees(all, keep)) {
    const row = all.find((p) => Number(p.ProcessId) === root) || { ProcessId: root };
    try {
      killRow(row, { source: 'dev:orphan-worktree-tree', tree: true });
      console.log(`  Killed orphaned worktree process tree PID ${root}`);
      killed++;
    } catch {
      // Already gone, or exited between the snapshot and the kill.
    }
  }
  return killed;
}

function killStrayBackendHelpersWindows() {
  // 1回のスナップショットを対象抽出と親生死判定の両方に使う。
  const all = queryWin32Processes('ProcessId > 4');
  const alivePids = new Set(all.map((p) => Number(p.ProcessId)));
  // NOTE: Whole trees first — the per-process rule below misses them (see
  // killOrphanWorktreeTrees).
  let killed = killOrphanWorktreeTrees(all);
  for (const proc of all) {
    const pid = Number(proc.ProcessId);
    if (!Number.isInteger(pid) || pid === process.pid) continue;
    const cmd = `${proc.CommandLine || ''} ${proc.ExecutablePath || ''}`;
    const parentDead = !alivePids.has(Number(proc.ParentProcessId));
    const isWhisper = /whisper-daemon\.mjs/i.test(cmd);
    const isOrphanPlaywrightBrowser = /ms-playwright/i.test(cmd) && parentDead;
    const isOrphanWorktreeHelper = /[\\/]\.worktrees[\\/]/.test(cmd) && parentDead;
    // Class 4: non-interactive CLI agent left orphaned by a backend swap. The
    // --print / stream-json signature distinguishes machine invocations from a
    // user's interactive session, which must NEVER be killed (no --print).
    const isOrphanCliAgent =
      /\b(claude|codex|gemini)(\.exe)?\b/i.test(cmd) &&
      /--print|--output-format[= ]stream-json/i.test(cmd) &&
      parentDead;
    if (!isWhisper && !isOrphanPlaywrightBrowser && !isOrphanWorktreeHelper && !isOrphanCliAgent)
      continue;
    const label = isWhisper
      ? 'whisper-daemon'
      : isOrphanPlaywrightBrowser
        ? 'orphaned playwright browser'
        : isOrphanWorktreeHelper
          ? 'orphaned worktree helper'
          : 'orphaned CLI agent';
    try {
      killRow(proc, own('dev-restart-backend', `stray-helper ${label}`, { tree: true }));
      console.log(`  Killed ${label} PID ${pid}`);
      killed++;
    } catch (err) {
      const msg = err.stderr ? err.stderr.toString() : err.message || '';
      // 既に(先行のツリーkillで)死んでいるケースは正常。
      if (!/not found|見つかりません/i.test(msg)) {
        console.warn(`  Failed to kill ${label} PID ${pid}: ${msg.trim()}`);
      }
    }
  }
  return killed;
}

function killStrayBackendHelpersPosix() {
  let stdout = '';
  try {
    stdout = execSync('ps -eo pid,ppid,args', {
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'ignore'],
    });
  } catch (err) {
    console.warn(`  Could not list processes: ${err.message}`);
    return 0;
  }
  const rows = stdout
    .split('\n')
    .slice(1)
    .map((l) => l.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/))
    .filter(Boolean)
    .map((m) => ({ pid: parseInt(m[1], 10), ppid: parseInt(m[2], 10), args: m[3] }));
  const alivePids = new Set(rows.map((r) => r.pid));
  const selectedAt = Date.now();
  let killed = 0;
  for (const r of rows) {
    if (r.pid === process.pid) continue;
    // POSIX では孤児は init(1) に付け替えられる — ppid 1 も「親死亡」扱い。
    const parentDead = r.ppid === 1 || !alivePids.has(r.ppid);
    const isWhisper = /whisper-daemon\.mjs/i.test(r.args);
    const isOrphanPlaywrightBrowser = /ms-playwright/i.test(r.args) && parentDead;
    const isOrphanWorktreeHelper = /[\\/]\.worktrees[\\/]/.test(r.args) && parentDead;
    // Class 4: orphaned non-interactive CLI agent (see Windows variant).
    const isOrphanCliAgent =
      /\b(claude|codex|gemini)\b/i.test(r.args) &&
      /--print|--output-format[= ]stream-json/i.test(r.args) &&
      parentDead;
    if (!isWhisper && !isOrphanPlaywrightBrowser && !isOrphanWorktreeHelper && !isOrphanCliAgent)
      continue;
    try {
      forceKillPid(r.pid, own('dev-restart-backend', 'stray-helper', { selectedAt }));
      console.log(`  Killed stray backend helper PID ${r.pid}`);
      killed++;
    } catch (err) {
      if (!/not found/.test(err.message)) {
        console.warn(`  Failed to kill PID ${r.pid}: ${err.message}`);
      }
    }
  }
  return killed;
}

/**
 * .agent-pids/ ディレクトリを走査し、前回クラッシュ時の残存エージェントプロセスをkillする。
 * ポート3001をLISTENしているプロセスは保護（CLAUDE.md制約遵守）。
 */
function cleanupAgentPidFiles() {
  if (!fs.existsSync(AGENT_PID_DIR)) return;

  const files = fs.readdirSync(AGENT_PID_DIR).filter((f) => f.endsWith('.pid'));
  if (files.length === 0) return;

  console.log(`  Found ${files.length} agent PID file(s), cleaning up...`);

  for (const file of files) {
    const filepath = path.join(AGENT_PID_DIR, file);
    try {
      const content = fs.readFileSync(filepath, 'utf-8');
      const info = JSON.parse(content);
      const pid = info.pid;

      // NOTE: Task 1575 — killed only while the PID is still the recorded
      // process (spawn time or birth in the file); a legacy file without one
      // is removed without killing. 3001 stays protected: the backend may be
      // running from another dev.js.
      const outcome = devOwner.killPidFileProcess(info, {
        source: 'dev:agent-pid-file',
      });
      if (outcome === 'killed')
        console.log(`  Killed zombie agent process PID ${pid} (${info.role})`);
      else if (outcome === 'legacy')
        console.log(`  PID file for ${pid} has no identity — removed without killing.`);
      else if (outcome === 'refused')
        console.log(`  PID ${pid} is no longer the recorded process — skipped.`);

      // PIDファイルを削除（生存有無に関わらず）
      fs.unlinkSync(filepath);
    } catch (err) {
      // 不正なPIDファイルは削除
      console.log(`  Removing invalid PID file: ${file}`);
      try {
        fs.unlinkSync(filepath);
      } catch {}
    }
  }
}

/**
 * バックエンドプロセス(シェルラッパーのPID)をファイルに永続化する。
 * @param {number} pid
 */
function writeBackendPidFile(pid) {
  try {
    fs.mkdirSync(DESKTOP_DATA_DIR, { recursive: true });
    fs.writeFileSync(
      BACKEND_PID_FILE,
      JSON.stringify({ pid, startedAt: new Date().toISOString(), ...devOwner.identityFields(pid) }),
    );
  } catch {
    // ベストエフォート — 書き込めなくても次回起動時はポートスキャンにフォールバックする
  }
}

/**
 * バックエンドPIDファイルを削除する（正常停止時に呼ぶ）。
 */
function removeBackendPidFile() {
  try {
    fs.unlinkSync(BACKEND_PID_FILE);
  } catch {}
}

/**
 * 前回の dev.js 実行が終了ハンドラを通らずに終わった場合（ターミナルを閉じた、
 * クラッシュ、タスクマネージャーからの強制終了など）に残ったバックエンドプロセスを
 * 起動前にクリーンアップする。ポート/netstat ベースのヒューリスティックより先に、
 * 記録済みPIDへの直接的なツリーkillを試みることで、生存プロセスとオーナー不明の
 * ゴーストソケットを確実に区別する。
 */
function cleanupPreviousBackendPidFile() {
  if (!fs.existsSync(BACKEND_PID_FILE)) return;
  let info;
  try {
    info = JSON.parse(fs.readFileSync(BACKEND_PID_FILE, 'utf-8'));
  } catch {
    removeBackendPidFile();
    return;
  }
  const pid = info && info.pid;
  if (pid && isProcessRunning(pid)) {
    if (isRapitasOwnedProcess(pid)) {
      log.info(
        `Found backend PID file from a previous run (PID ${pid}, still running) — cleaning up...`,
      );
      if (
        devOwner.killPidFileProcess(info, own('dev-port-free', 'previous-backend')) === 'killed'
      ) {
        log.info(`Killed leftover backend PID ${pid}`);
        sleepSync(1000);
      } else {
        log.warn(`Leftover backend PID ${pid} could not be identified — not killed.`);
      }
    } else {
      log.warn(
        `Backend PID file points at PID ${pid}, which no longer looks rapitas-related — leaving it alone.`,
      );
    }
  }
  removeBackendPidFile();
}

/**
 * フロントエンドプロセス(pnpmラッパーのPID)をファイルに永続化する。
 * @param {number} pid
 */
function writeFrontendPidFile(pid) {
  try {
    fs.mkdirSync(DESKTOP_DATA_DIR, { recursive: true });
    fs.writeFileSync(
      FRONTEND_PID_FILE,
      JSON.stringify({ pid, startedAt: new Date().toISOString(), ...devOwner.identityFields(pid) }),
    );
  } catch {
    // ベストエフォート — 書き込めなくても次回起動時はポートスキャンにフォールバックする
  }
}

/**
 * フロントエンドPIDファイルを削除する（正常停止時に呼ぶ）。
 */
function removeFrontendPidFile() {
  try {
    fs.unlinkSync(FRONTEND_PID_FILE);
  } catch {}
}

/**
 * 前回の dev.js 実行が終了ハンドラを通らずに終わった場合に残ったフロントエンド
 * プロセスツリーを起動前にクリーンアップする。cleanupPreviousBackendPidFile と同じ
 * 理由付け: ポート/netstat ベースのヒューリスティックだけでは、ポートに直接bind
 * していないTurbopack/webpackのコンパイラ子プロセスが生き残ったまま次回起動を
 * 待ってしまい、新しいフロントエンドと同じ `.next` ビルドキャッシュを奪い合って
 * 両方ハングする(「画面が読み込み中のまま」の実際の原因)。
 */
function cleanupPreviousFrontendPidFile() {
  if (!fs.existsSync(FRONTEND_PID_FILE)) return;
  let info;
  try {
    info = JSON.parse(fs.readFileSync(FRONTEND_PID_FILE, 'utf-8'));
  } catch {
    removeFrontendPidFile();
    return;
  }
  const pid = info && info.pid;
  if (pid && isProcessRunning(pid)) {
    if (isRapitasOwnedProcess(pid)) {
      log.info(
        `Found frontend PID file from a previous run (PID ${pid}, still running) — cleaning up...`,
      );
      if (devOwner.killPidFileProcess(info, { source: 'dev:previous-frontend' }) === 'killed') {
        log.info(`Killed leftover frontend PID ${pid}`);
        sleepSync(1000);
      } else {
        log.warn(`Leftover frontend PID ${pid} could not be identified — not killed.`);
      }
    } else {
      log.warn(
        `Frontend PID file points at PID ${pid}, which no longer looks rapitas-related — leaving it alone.`,
      );
    }
  }
  removeFrontendPidFile();
}

if (useWatch) {
  console.log('Starting development servers for Tauri (SQLite) with HOT RELOAD...');
  console.log(
    '⚠️  注意: ファイル変更時にバックエンドが再起動します。AIエージェント実行中は中断される可能性があります。',
  );
} else {
  console.log('Starting development servers for Tauri (SQLite) in STABLE mode...');
  console.log(
    'ℹ️  バックエンドのホットリロードは無効です。コード変更後は手動で再起動してください。',
  );
  console.log('ℹ️  ホットリロードを有効にするには: node scripts/dev.js --watch');
}

// 開発モード用にダミーのsidecarバイナリを作成（Tauriがパスを検証するため）
const targetTriple = 'x86_64-pc-windows-msvc';
const dummyBinaryPath = path.join(BINARIES_DIR, `rapitas-backend-${targetTriple}.exe`);

if (!fs.existsSync(BINARIES_DIR)) {
  fs.mkdirSync(BINARIES_DIR, { recursive: true });
}

// 'wx' decides it in one call: an existsSync ahead of the write left a window
// in which a concurrent dev.js could truncate a sidecar the other just made.
try {
  fs.writeFileSync(dummyBinaryPath, '', { flag: 'wx' });
  console.log(`Created dummy sidecar binary for development: ${dummyBinaryPath}`);
} catch (err) {
  if (err.code !== 'EEXIST') throw err;
}

// 開発モード用にダミーの.next-tauriディレクトリを作成
const NEXT_TAURI_DIR = path.join(FRONTEND_DIR, '.next-tauri');
if (!fs.existsSync(NEXT_TAURI_DIR)) {
  console.log('Creating dummy .next-tauri directory for development...');
  fs.mkdirSync(NEXT_TAURI_DIR, { recursive: true });
  fs.writeFileSync(
    path.join(NEXT_TAURI_DIR, 'index.html'),
    '<!-- Dummy file for Tauri dev mode -->',
  );
  console.log(`Created: ${NEXT_TAURI_DIR}`);
}

let backend = null;
// restartBackend と hotRestartBackend で共有する再起動ガード。
// 2026-10-10 実測: restartBackend にガードが無く、hotRestartBackend の
// isHotRestarting とも別変数だったため、exit 75 の自動再起動と watchdog 発の
// 再起動が重なって startBackend() が多重に走った。`backend` は単一変数なので
// 後の spawn が前を上書きし、先に起動したプロセスは追跡不能のまま生き残る。
// 結果 :3001 に 3 つのバックエンドが同時 LISTEN し、同一 SQLite を取り合って
// theme advance が最大 18 秒まで劣化した。restartFrontend の
// isFrontendRestarting と同じ形で片方だけを通す。
let isBackendRestarting = false;
let frontend = null;
let actualBackendPort = BACKEND_PORT;
let actualFrontendPort = FRONTEND_PORT;
let isHotRestarting = false;
let fileWatchers = [];
let lastRestartCompletedAt = 0;

// ─── Prisma prepare cache ───
// `prisma generate` + init-SQL regeneration is the dominant dev-startup cost
// (multiple seconds) and previously ran on EVERY (re)start regardless of whether
// anything changed. We stamp the inputs that determine the output and skip the
// whole step when they're unchanged AND the generated artifacts still exist.
const PRISMA_PREPARE_STAMP = path.join(DESKTOP_DATA_DIR, '.prisma-prepare-stamp');
const PRISMA_SCHEMA_SOURCE_DIR = path.join(BACKEND_DIR, 'prisma', 'schema');
const SQLITE_INIT_SQL_OUTPUT = path.join(BACKEND_DIR, 'src', 'generated', 'sqlite-init-sql.ts');
// The sqlite schema's custom `output` (prisma/schema.desktop/_generators.prisma)
// — separate from the postgres schema's own `generated/prisma-postgres` folder,
// so a concurrently-running postgres dev backend can no longer clobber this
// desktop client (or vice versa). See prisma/schema/_generators.prisma for why.
const PRISMA_CLIENT_OUTPUT = path.join(BACKEND_DIR, 'generated', 'prisma-sqlite', 'index.js');
// The POSTGRES client. Desktop dev never queries postgres, but this client is
// what `tsc` types `config/database.ts` against — and the pre-push hook runs
// tsc. Generating only the sqlite client left the postgres one stale the moment
// a model was added, which made the typecheck fail and blocked EVERY push from
// this checkout with no way to recover: dev startup did not regenerate it, so
// restarting could not clear it either. Measured 2026-08-24: 16 standing type
// errors and 15 unpushed commits. `prisma generate` reads the schema only and
// needs no live database, so generating it here costs nothing but time.
const PRISMA_POSTGRES_CLIENT_OUTPUT = path.join(
  BACKEND_DIR,
  'generated',
  'prisma-postgres',
  'index.js',
);

/**
 * Hash every input that affects the generated Prisma clients / init SQL.
 * A change in any of these must force a regenerate, so all are folded in:
 * the source schema files, the scripts that transform them, and the Prisma
 * version (generated client format can change across versions).
 * @returns {string} hex digest, or "" if inputs can't be read (forces regenerate)
 */
function computePrismaPrepareHash() {
  try {
    const hash = crypto.createHash('sha256');
    // Source Prisma schema files (prismaSchemaFolder layout under prisma/schema/).
    const schemaFiles = fs
      .readdirSync(PRISMA_SCHEMA_SOURCE_DIR)
      .filter((f) => f.endsWith('.prisma'))
      .sort();
    for (const file of schemaFiles) {
      hash.update(file);
      hash.update(fs.readFileSync(path.join(PRISMA_SCHEMA_SOURCE_DIR, file)));
    }
    // The transform scripts themselves — their logic affects the output.
    for (const script of ['generate-sqlite-prisma-schema.cjs', 'generate-sqlite-init-sql.cjs']) {
      hash.update(fs.readFileSync(path.join(BACKEND_DIR, 'scripts', script)));
    }
    const pkg = JSON.parse(fs.readFileSync(path.join(BACKEND_DIR, 'package.json'), 'utf8'));
    hash.update(String(pkg.devDependencies?.prisma || ''));
    hash.update(String(pkg.dependencies?.['@prisma/client'] || ''));
    return hash.digest('hex');
  } catch {
    // Can't read inputs → return "" so the cache is treated as invalid.
    return '';
  }
}

/**
 * True when the previous prepare output is still valid for the current inputs:
 * the stamp matches the current hash AND both generated artifacts exist
 * (a stamp without artifacts is stale and must not short-circuit generation).
 *
 * NOTE: this used to also guard against PROVIDER DRIFT (a postgres client left
 * behind in the shared `node_modules/.prisma/client` by a web-dev launch, which
 * would boot against the desktop's sqlite `file:` URL and throw
 * PrismaClientInitializationError). That's now structurally impossible — the
 * sqlite schema generates to its OWN `generated/prisma-sqlite` folder (see
 * prisma/schema.desktop/_generators.prisma), separate from the postgres
 * backend's `generated/prisma-postgres` — so a concurrently-running postgres
 * dev backend can no longer clobber this client. Only the existence checks
 * remain.
 * @param {string} currentHash
 * @returns {boolean}
 */
/**
 * Whether a generated Prisma client still matches the schema copy shipped
 * beside it.
 *
 * @param {string} clientEntry - Path to the client's index.js.
 * @returns {boolean} false when the client looks partially written or clobbered.
 */
function isGeneratedClientSelfConsistent(clientEntry) {
  try {
    const embeddedSchema = path.join(path.dirname(clientEntry), 'schema.prisma');
    if (!fs.existsSync(embeddedSchema)) return false;
    // One second of slack: a single generate writes these back to back.
    return fs.statSync(embeddedSchema).mtimeMs >= fs.statSync(clientEntry).mtimeMs - 1000;
  } catch {
    return false;
  }
}

function isPrismaPrepareCacheValid(currentHash) {
  if (!currentHash) return false;
  if (!fs.existsSync(PRISMA_PREPARE_STAMP)) return false;
  try {
    if (fs.readFileSync(PRISMA_PREPARE_STAMP, 'utf8').trim() !== currentHash) {
      return false;
    }
    if (!fs.existsSync(PRISMA_CLIENT_OUTPUT)) return false;
    if (!fs.existsSync(PRISMA_POSTGRES_CLIENT_OUTPUT)) return false;
    if (fs.statSync(SQLITE_INIT_SQL_OUTPUT).size === 0) return false;
    // The stamp fingerprints the INPUT schema, so a client corrupted after the
    // fact stays "valid" forever. On 2026-08-28 a `prisma generate` run from
    // outside dev.js left index.js carrying a `cpuTimeMs` column that exists in
    // neither the schema nor the database; the stamp still matched, generation
    // was skipped on every restart, and every agentExecution read and write
    // failed for hours. A full generate writes the client and its embedded
    // schema copy together, so the copy being OLDER than the client is proof
    // the output was written by something other than a complete generate.
    if (!isGeneratedClientSelfConsistent(PRISMA_CLIENT_OUTPUT)) return false;
    if (!isGeneratedClientSelfConsistent(PRISMA_POSTGRES_CLIENT_OUTPUT)) return false;
  } catch {
    return false;
  }
  return true;
}

/**
 * Desktop dev 用 SQLite Prisma Client と初期化SQLを生成
 */
function syncDatabaseAndGenerateClient() {
  console.log('\nPreparing desktop SQLite database...');
  try {
    fs.mkdirSync(DESKTOP_DATA_DIR, { recursive: true });
  } catch (err) {
    console.error('Failed to create desktop data directory:', err.message);
    throw err;
  }

  // Skip the expensive `prisma generate` when nothing that affects it changed.
  const prepareHash = computePrismaPrepareHash();
  if (isPrismaPrepareCacheValid(prepareHash)) {
    console.log('Schema unchanged — reusing generated Prisma Client (cached).');
    console.log(`Desktop SQLite database: ${DESKTOP_DB_PATH}`);
    return;
  }

  console.log('Generating SQLite Prisma Client and init SQL...');
  try {
    execSync('bun run db:prepare:sqlite', {
      cwd: BACKEND_DIR,
      stdio: 'inherit',
      env: {
        ...process.env,
        RAPITAS_DB_PROVIDER: 'sqlite',
        DATABASE_URL: `file:${DESKTOP_DB_PATH}`,
      },
    });
    // Keep the postgres client in step with the schema even though desktop dev
    // never queries it — the typecheck (and therefore the pre-push hook) reads
    // its types. Offline: `prisma generate` only reads prisma/schema.
    console.log('Generating PostgreSQL Prisma Client (types only)...');
    execSync('bun run db:generate', {
      cwd: BACKEND_DIR,
      stdio: 'inherit',
      env: { ...process.env },
    });
    // Record inputs only after a successful generate so a failed run never
    // leaves a stamp that would wrongly skip the next attempt.
    if (prepareHash) {
      try {
        fs.writeFileSync(PRISMA_PREPARE_STAMP, prepareHash);
      } catch {
        // Non-fatal: a missing stamp just means we regenerate next time.
      }
    }
    console.log(`Desktop SQLite database: ${DESKTOP_DB_PATH}`);
  } catch (err) {
    console.error('Failed to prepare SQLite Prisma Client:', err.message);
    throw err;
  }
}

/**
 * フロントエンドの生成レジストリ（messages/{ja,en}.json・agents パネル一覧）を
 * フラグメントから再生成する。バックエンド（backlog-scheduler.ts）・フロント
 * エンド双方が起動前に最新の生成物を参照できるよう、バックエンド起動より前に
 * 呼び出すこと（task #675 — 6箇所の追記衝突を分離ファイル+自動集約に置き換えた
 * 構造の一部）。
 */
function generateFrontendRegistries() {
  console.log('\nGenerating frontend registries (messages, agents panels)...');
  try {
    execSync('node scripts/generate-messages.mjs', { cwd: FRONTEND_DIR, stdio: 'inherit' });
    execSync('node scripts/generate-agents-panels.mjs', { cwd: FRONTEND_DIR, stdio: 'inherit' });
  } catch (err) {
    console.error('Failed to generate frontend registries:', err.message);
    throw err;
  }
}

/**
 * バックエンドのルートドメインバレル（routes/<domain>/index.ts）を
 * route-barrel-legacy-manifest.json + *.routes.ts 自動検出から再生成する。
 * 失敗時は例外をthrowしてバックエンドを起動させない（fail-closed）——
 * 転記ミスやalias衝突をルートのサイレント欠落ではなく起動不能として検知
 * できるようにするため（task #678）。
 */
function generateRouteBarrels() {
  console.log('\nGenerating backend route barrels...');
  try {
    execSync('node scripts/generate-route-barrels.cjs', { cwd: BACKEND_DIR, stdio: 'inherit' });
  } catch (err) {
    console.error('Failed to generate route barrels:', err.message);
    throw err;
  }
}

// 再起動要求を示す終了コード
const RESTART_EXIT_CODE = 75;

// Bunクラッシュ（Segmentation fault等）を示す終了コード
// 134=SIGABRT, 139=SIGSEGV, 3=Bun "Internal assertion failure" panic
// (Bun panics on Windows surface as exit code 3 at the bun script wrapper layer.)
const BUN_CRASH_EXIT_CODES = [3, 134, 139];

// クラッシュリカバリの設定
const MAX_CRASH_RETRIES = 3;
const CRASH_RETRY_DELAY_MS = 2000;
const CRASH_WINDOW_MS = 30000; // この期間内のクラッシュ回数をカウント
let crashTimestamps = [];

/**
 * バックエンドプロセスを起動する
 * @param {number} retryCount - クラッシュリカバリのリトライ回数（内部使用）
 */
/** 再起動後、ポートで待ち受けているか確かめるまでの猶予。 */
const BACKEND_LIVENESS_GRACE_MS = 45000;

/**
 * 再起動を試みた後、バックエンドが実際に応答しているか確かめる。
 *
 * `startBackend` はプロセスを起こすだけで、起動できたことは保証しない。起動時に
 * 例外を投げればプロセスは死に、exit ハンドラが再び拾う——が、プロセスが残ったまま
 * 待ち受けないケースは誰も拾わない。ここで一度だけ確かめて、駄目なら黙らずに言う。
 */
async function verifyBackendListening() {
  try {
    const res = await fetch(`http://127.0.0.1:${actualBackendPort}/health`, {
      signal: AbortSignal.timeout(5000),
    });
    if (res.ok) return;
  } catch {
    // 応答なし = 下記へ
  }
  console.error(`\n❌ Backend was restarted but is not answering on port ${actualBackendPort}.`);
  console.error(`  Every UI screen will sit loading until this is resolved.`);
  notifyBackendDown(crashTimestamps.length);
}

/**
 * バックエンドが自動回復を諦めたことを、コンソール以外にも届ける。
 *
 * 2026-08-27 の停止は、まさにコンソールにしか出ない（実際には出てすらいなかった）
 * ことが問題だった。dev.js のログを常時見ている人はいない。OSの通知に出せば、
 * 画面が読み込み中のまま放置される前に気づける。
 *
 * 失敗しても無視する（通知の失敗で開発サーバーを止めない）。
 * @param {number} crashes - ウィンドウ内のクラッシュ回数
 */
function notifyBackendDown(crashes) {
  showBalloon(
    'rapitas: バックエンドが停止しました',
    `${crashes}回連続でクラッシュし自動回復を停止。手動で再起動してください。`,
  );
}

/**
 * Best-effort Windows balloon notification; a no-op elsewhere.
 *
 * @param {string} title - Balloon title / 通知タイトル
 * @param {string} body - Balloon text / 通知本文
 */
function showBalloon(title, body) {
  try {
    // PowerShell のバルーン通知。Windows 以外では何も起きない。
    const ps = [
      '[reflection.assembly]::LoadWithPartialName("System.Windows.Forms") | Out-Null;',
      '$n = New-Object System.Windows.Forms.NotifyIcon;',
      '$n.Icon = [System.Drawing.SystemIcons]::Error;',
      '$n.BalloonTipTitle = "' + title + '";',
      '$n.BalloonTipText = "' + body + '";',
      '$n.Visible = $true; $n.ShowBalloonTip(20000); Start-Sleep -Seconds 6; $n.Dispose();',
    ].join(' ');
    spawn('powershell', ['-NoProfile', '-WindowStyle', 'Hidden', '-Command', ps], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    }).unref();
  } catch {
    // 通知は best-effort。
  }
}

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
      `Backend still cannot start after ${backendStartRetries - 1} retries — port ${actualBackendPort} is held. Retrying every ${plan.delayMs / 1000}s.`,
    );
    showBalloon(
      'rapitas: バックエンドを起動できません',
      `ポート ${actualBackendPort} を別のプロセスが掴んでいます。1分ごとに自動で再試行を続けます。`,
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

let cachedOwnerToken;
/** This dev.js's identity for the servers it starts; read once (dev-owner.cjs). */
function ownerToken() {
  if (cachedOwnerToken === undefined) cachedOwnerToken = devOwner.resolveOwnerToken();
  return cachedOwnerToken;
}

function startBackend(retryCount = 0) {
  // 二重 spawn の最後の歯止め。`backend` は単一変数なので、生きているプロセスを
  // 上書きすると前のプロセスが追跡不能のまま :3001 を LISTEN し続ける
  // (2026-10-10 に 3 重起動として実測)。ガードを足した今も、将来新しい呼び出し
  // 経路が増えたときに静かに再発させないため、ここで弾いて理由を残す。
  if (backend && backend.exitCode === null && backend.signalCode === null) {
    console.error(
      `❌ Refusing to start a second backend: PID ${backend.pid} is still running. ` +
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
  if (isPortListening(actualBackendPort) && getListeningPids(actualBackendPort).size === 0) {
    if (!forceKillAllOnPort(actualBackendPort)) {
      console.error(
        `❌ Refusing to start the backend: a ghost socket still holds port ${actualBackendPort}.`,
      );
      scheduleBackendStartRetry();
      return;
    }
  }
  const holders = [...getListeningPids(actualBackendPort)].filter((p) => p !== process.pid);
  if (holders.length > 0) {
    console.error(
      `❌ Refusing to start the backend: port ${actualBackendPort} is still held by PID(s) ` +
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
    console.log(`\n🔄 Crash recovery attempt ${retryCount}/${MAX_CRASH_RETRIES}...`);
  }

  // NOTE: The owner token lets the backend stop itself when this dev.js is gone
  // (task 1575). Every start, including the exit-75 restart, comes through here.
  backend = spawn('bun', ['run', backendScript], {
    cwd: BACKEND_DIR,
    stdio: 'inherit',
    shell: true,
    env: devOwner.buildOwnedEnv(
      {
        ...process.env,
        TAURI_BUILD: 'true',
        RAPITAS_DB_PROVIDER: 'sqlite',
        DATABASE_URL: `file:${DESKTOP_DB_PATH}`,
        RAPITAS_DATA_DIR: DESKTOP_DATA_DIR,
        PORT: String(actualBackendPort),
      },
      ownerToken(),
    ),
  });
  // Exact birth for the restart path; falls back to the spawn window.
  devOwner.recordSpawnIdentitySync(backend);

  if (backend.pid) {
    writeBackendPidFile(backend.pid);
  }

  backend.on('error', (err) => console.error('Backend error:', err));

  // 再起動要求の終了コードとクラッシュリカバリを監視
  backend.on('exit', (code) => {
    if (isCleaningUp) return; // cleanup中の終了は無視
    if (code === RESTART_EXIT_CODE) {
      console.log(
        `\n🔄 Backend exited with restart code (${RESTART_EXIT_CODE}), initiating restart...`,
      );
      // プロセスは既に終了済みなのでシャットダウンAPIの呼び出しをスキップ
      restartBackend(true).catch((err) => {
        console.error('❌ Backend restart failed:', err);
      });
      return;
    }

    // 正常終了(0)以外はすべてクラッシュとして扱う。
    //
    // 以前は BUN_CRASH_EXIT_CODES に列挙した終了コードだけを回復対象にしていた。
    // 2026-08-27、blobワーカー内の未捕捉例外でバックエンドが通常の異常終了をした
    // ところ、列挙に無いため素通りし、再起動もメッセージも出ないまま75分間停止した。
    // ユーザーが画面の異常に気づくまで誰も分からなかった。
    //
    // dev.js から見れば意図しない終了はすべてクラッシュである。「どの終了コードなら
    // 死んでよいか」を列挙する設計自体が誤りだった。
    // NOTE: Exit 0 stays "stopped on purpose" — the startup port retry stops the
    // backend without isBackendRestarting, so restarting here could double-start
    // it. The backend exits non-zero on failure (exit-policy.ts); this line only
    // makes an unexplained clean exit visible instead of silent.
    if (code === 0 && !isBackendRestarting) {
      log.warn('Backend exited with code 0 without a restart request — not restarting it.');
    }

    if (code !== 0) {
      const now = Date.now();
      // 古いクラッシュタイムスタンプを除去
      crashTimestamps = crashTimestamps.filter((t) => now - t < CRASH_WINDOW_MS);
      crashTimestamps.push(now);

      const crashKind =
        code === 3
          ? 'Internal assertion failure (Bun panic)'
          : code === 134
            ? 'SIGABRT (assertion / abort)'
            : code === 139
              ? 'SIGSEGV (segmentation fault)'
              : code === null
                ? 'terminated by signal'
                : 'unexpected exit (uncaught exception?)';
      console.error(`\n⚠️ Backend exited unexpectedly: code ${code} (${crashKind})`);

      if (crashTimestamps.length <= MAX_CRASH_RETRIES) {
        console.log(
          `  Auto-recovering in ${CRASH_RETRY_DELAY_MS}ms... (crash ${crashTimestamps.length}/${MAX_CRASH_RETRIES} in last ${CRASH_WINDOW_MS / 1000}s)`,
        );
        backend = null;
        setTimeout(async () => {
          // ポートが解放されるのを待つ
          try {
            await waitForPortRelease(actualBackendPort, 5000);
          } catch {
            // ポート未解放でも試行
          }
          // NOTE: The most common crash right after a merge is a dependency the
          // pulled code needs but node_modules lacks (2026-11-07: `qrcode`).
          // Retrying on the same tree crashes the same way; sync it first.
          if (!runDependencySync('restart')) return;
          startBackend(crashTimestamps.length);

          // 起動を試みても、上がったかどうかは別の話。プロセスは残るが
          // ポートで待ち受けないケース（起動時例外など）を検知して黙らせない。
          setTimeout(() => {
            void verifyBackendListening();
          }, BACKEND_LIVENESS_GRACE_MS);
        }, CRASH_RETRY_DELAY_MS);
      } else {
        console.error(
          `\n❌ Backend crashed ${crashTimestamps.length} times in ${CRASH_WINDOW_MS / 1000}s. Stopping auto-recovery.`,
        );
        console.error(`  THE BACKEND IS NOW DOWN AND WILL NOT COME BACK ON ITS OWN.`);
        console.error(`  Every UI screen will sit loading until it is restarted manually.`);
        if (BUN_CRASH_EXIT_CODES.includes(code)) {
          console.error(`  Bun runtime crash — try upgrading Bun: bun upgrade`);
        }
        notifyBackendDown(crashTimestamps.length);
      }
    }
  });
}

/**
 * バックエンドを完全に停止する（グレースフルシャットダウン→ポート解放確認）
 * @param {boolean} skipShutdownApi - trueの場合、プロセスが既に終了済みなのでシャットダウンAPIの呼び出しをスキップ
 */
async function stopBackendCompletely(skipShutdownApi = false) {
  // NOTE: A start-retry armed by a refused start must not fire while this stop
  // awaits the port release: it spawned a backend in that window and the stop
  // then dropped its handle, so a second backend started beside it
  // (2026-11-23 06:53). The caller that stops decides when to start again.
  if (backendStartRetryTimer) {
    clearTimeout(backendStartRetryTimer);
    backendStartRetryTimer = null;
  }
  const stoppedBackend = backend;
  const isRunning = backend && !backend.killed && backend.exitCode === null;

  if (!skipShutdownApi && isRunning) {
    console.log('  Requesting graceful shutdown of backend...');

    // HTTPでシャットダウンAPIを呼び出す
    try {
      const http = require('http');
      await new Promise((resolve, reject) => {
        const req = http.request(
          {
            hostname: '127.0.0.1',
            port: actualBackendPort,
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
              console.log(`  Shutdown API response: ${res.statusCode}`);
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
            console.log(`  Shutdown API unavailable (${err.code || err.message}), will force stop`);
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
      const exited = await waitForProcessExit(backend, 20000);
      if (!exited) {
        console.log('  Backend did not exit in time, forcing stop...');
        killProcessTree(backend, 'dev-restart-backend', OWN_BACKEND);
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
        killProcessTree(backend, 'dev-restart-backend', OWN_BACKEND);
        console.log('  Backend force-stopped.');
      }
    }
  } else if (!isRunning) {
    console.log('  Backend process already exited.');
  }

  // ポートが完全に解放されるまで待機
  try {
    await waitForPortRelease(actualBackendPort, 20000);
    console.log(`  Port ${actualBackendPort} released successfully.`);
  } catch {
    console.log(`  Port ${actualBackendPort} not yet released, forcing cleanup...`);
    const released = forceKillAllOnPort(actualBackendPort);
    if (released) {
      console.log(`  Port ${actualBackendPort} released after force cleanup.`);
    } else {
      console.log(`  Port ${actualBackendPort} still not released (will auto-clear).`);
    }
  }

  // Clear only the handle this stop began with (backendHandleAfterStop).
  backend = backendHandleAfterStop(backend, stoppedBackend);
  if (backend === null) removeBackendPidFile();
}

// Set when syncForLaunch stopped the frontend to reinstall it; the restart
// path brings it back once the backend is up.
let frontendStoppedForDeps = false;
// Set when a dependency sync failed: the liveness check must not bring the
// frontend back on the tree that failed to install.
let dependencySyncBlocked = false;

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
    repoRoot: REPO_ROOT,
    log: { info: (m) => console.log(m), warn: (m) => log.warn(m), error: (m) => log.error(m) },
    stopFrontend: () => {
      console.log('  Stopping the frontend so its dependencies can be reinstalled...');
      killProcessTree(frontend);
      sleepSync(1000);
      if (isPortListening(actualFrontendPort)) forceKillAllOnPort(actualFrontendPort);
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
  dependencySyncBlocked = true;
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
  if (isBackendRestarting) {
    console.log('  Backend restart already in progress, skipping...');
    return;
  }
  isBackendRestarting = true;
  try {
    await restartBackendInner(processAlreadyExited);
  } finally {
    isBackendRestarting = false;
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
  console.log('  Step 3/6: Pulling the latest commits...');
  await pullLatestOnLaunch('restart');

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
  crashTimestamps = []; // フルリスタート時はクラッシュカウンターをリセット
  startBackend();
  console.log('✅ Backend restart completed.');
  if (frontendStoppedForDeps) {
    frontendStoppedForDeps = false;
    restartFrontend('dependencies-reinstalled').catch((err) =>
      console.error('❌ Frontend restart after dependency sync failed:', err.message || err),
    );
  }

  // バックエンド再起動はユーザーが「コード変更を反映したい」タイミング。
  // フロントは長寿命プロセスで .next キャッシュだけが git HEAD から乖離していく
  // (2026-08-05 の CPU スピンはこれ: 再起動ボタンでは backend しか再起動されず
  // stale cache が生き残った)。乖離を検知したらフロントも道連れでリサイクルする。
  if (frontendNextCacheIsStale()) {
    console.log("🔄 git HEAD drifted from the frontend's .next build — recycling frontend too...");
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
 * Rust 変更を拾っていたら Tauri シェルを再ビルドする。
 *
 * NOTE: await しない。cargo build は分単位でかかり、待つとエージェントの
 * 生命線である backend の利用開始をその分遅らせる。変更が無ければ
 * 状態ファイルを見て即座に戻るので、毎回呼んでも安い。
 *
 * @param {string} cause - 呼び出し元(ログ用) / 発火元
 */
function kickTauriRebuild(cause) {
  void maybeRebuildTauri({
    repoRoot: REPO_ROOT,
    enabled: process.env.RAPITAS_AUTO_REBUILD_TAURI !== '0',
    log: { info: (m) => console.log(m), warn: (m) => log.warn(m) },
  }).catch((err) => log.warn(`[tauri-rebuild] (${cause}) unexpected failure: ${err.message}`));
}

/**
 * フロントエンドの .next ビルド基準(NEXT_BUILD_REF_FILE)が現在の git HEAD から
 * 乖離しているかを返す。判定不能時は false(誤リサイクルしない安全側)。
 *
 * @returns {boolean} 乖離していれば true / キャッシュが陳腐化していれば true
 */
function frontendNextCacheIsStale() {
  try {
    const head = execSync('git rev-parse HEAD', {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    }).trim();
    if (!head) return false;
    const lastRef = fs.readFileSync(NEXT_BUILD_REF_FILE, 'utf8').trim();
    return Boolean(lastRef) && lastRef !== head;
  } catch {
    return false;
  }
}

/**
 * バックエンドの /agents/system-status APIを呼び出し、
 * エージェント実行がアクティブかどうかをチェックする。
 * アクティブな場合、リスタートを抑制してエージェントの中断を防ぐ。
 * @returns {Promise<boolean>} エージェント実行中ならtrue
 */
async function isAgentExecutionActive() {
  try {
    const http = require('http');
    const data = await new Promise((resolve, reject) => {
      const req = http.get(
        {
          // Windows では "localhost" が IPv6 (::1) に解決され、
          // IPv4 のみでリッスンしているバックエンドに接続できないことがある
          hostname: '127.0.0.1',
          port: actualBackendPort,
          path: '/agents/system-status',
          timeout: 3000,
        },
        (res) => {
          let body = '';
          res.on('data', (chunk) => {
            body += chunk;
          });
          res.on('end', () => {
            try {
              resolve(JSON.parse(body));
            } catch {
              resolve(null);
            }
          });
        },
      );
      req.on('error', (err) => {
        console.log(`  [agent-check] system-status API error: ${err.message}`);
        resolve(null);
      });
      req.on('timeout', () => {
        console.log('  [agent-check] system-status API timeout (3s)');
        req.destroy();
        resolve(null);
      });
    });
    if (data && (data.activeExecutions > 0 || data.runningExecutions > 0)) {
      console.log(
        `  [agent-check] Agent active (activeExecutions=${data.activeExecutions}, runningExecutions=${data.runningExecutions})`,
      );
      return true;
    }
    if (data) {
      console.log(
        `  [agent-check] No active agents (activeExecutions=${data.activeExecutions}, runningExecutions=${data.runningExecutions})`,
      );
    }
    return false;
  } catch (err) {
    console.log(`  [agent-check] Exception: ${err.message || err}`);
    // APIが応答しない場合は安全側に倒してリスタート許可
    return false;
  }
}

/**
 * ホットリスタート: DB同期をスキップした軽量リスタート
 * ファイル変更検出時に使用。stopBackendCompletely() でグレースフルシャットダウンを経由する。
 */
async function hotRestartBackend() {
  if (isHotRestarting || isBackendRestarting) {
    console.log('  Backend restart already in progress, skipping hot restart...');
    return;
  }
  isHotRestarting = true;
  // full restart 側と同じガードも立てる。別変数のままでは hot と full が
  // 互いを素通りして二重 spawn になる(2026-10-10 の 3 重起動の経路)。
  isBackendRestarting = true;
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
    crashTimestamps = []; // ホットリスタート時はクラッシュカウンターをリセット
    startBackend();
    console.log('✅ Hot restart completed.');
  } catch (err) {
    console.error('❌ Hot restart failed:', err.message || err);
  } finally {
    isHotRestarting = false;
    isBackendRestarting = false;
    lastRestartCompletedAt = Date.now();
  }
}

/**
 * バックエンドの .ts ファイル変更を監視し、変更検出時にホットリスタートを実行する
 * schema.prisma の変更時はDB同期付きの完全リスタートを実行する
 */
function startFileWatcher() {
  const watchDirs = [
    'index.ts',
    'services',
    'utils',
    'routes',
    'config',
    'middleware',
    'schemas',
    'types',
  ];

  let debounceTimer = null;
  let pendingPrismaRestart = false;

  let pendingChanges = [];

  // 延期リスタート管理
  let hasDeferredChanges = false;
  let deferredPrismaChange = false;
  let deferredFiles = [];
  let deferCheckInterval = null;

  function startDeferredCheckInterval() {
    if (deferCheckInterval) return;
    deferCheckInterval = setInterval(async () => {
      if (!hasDeferredChanges) {
        clearInterval(deferCheckInterval);
        deferCheckInterval = null;
        return;
      }
      const agentActive = await isAgentExecutionActive();
      if (!agentActive) {
        clearInterval(deferCheckInterval);
        deferCheckInterval = null;
        const uniqueFiles = [...new Set(deferredFiles)].join(', ');
        console.log(`\n🔄 Agent finished. Applying deferred changes: ${uniqueFiles}`);
        const needsPrismaRestart = deferredPrismaChange;
        hasDeferredChanges = false;
        deferredPrismaChange = false;
        deferredFiles = [];
        if (needsPrismaRestart) {
          console.log('  Prisma schema changed, performing full restart with DB sync...');
          await restartBackend().catch((err) => {
            console.error('❌ Full restart failed:', err.message || err);
          });
        } else {
          await hotRestartBackend();
        }
      }
    }, 5000);
  }

  function handleChange(filename) {
    if (!filename) return;
    // リスタート中 or クールダウン中（3秒）はイベントを無視
    if (isHotRestarting) return;
    if (Date.now() - lastRestartCompletedAt < 3000) return;
    // NOTE: fs.watch on Windows returns backslash-separated paths; normalize before matching.
    const normalized = filename.replace(/\\/g, '/');
    // NOTE: Covers prismaSchemaFolder layout (schema/*.prisma).
    // `startsWith('schema.desktop/')` excludes re-generated files written during restart,
    // which would otherwise trigger an infinite restart loop.
    const isPrismaSchemaChange =
      normalized.endsWith('.prisma') && !normalized.startsWith('schema.desktop/');
    if (isPrismaSchemaChange) {
      pendingPrismaRestart = true;
    }
    // .ts ファイルまたは prisma schema のみ対象
    if (!filename.endsWith('.ts') && !isPrismaSchemaChange) {
      return;
    }
    pendingChanges.push(filename);
    // デバウンス: 500ms以内の連続変更をまとめる
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(async () => {
      debounceTimer = null;
      const changes = [...pendingChanges];
      pendingChanges = [];
      const uniqueFiles = [...new Set(changes)].join(', ');
      console.log(`\n📁 File change detected: ${uniqueFiles}`);

      // エージェント実行中はリスタートを延期し、完了後に自動リスタート
      const agentActive = await isAgentExecutionActive();
      if (agentActive) {
        hasDeferredChanges = true;
        if (pendingPrismaRestart) deferredPrismaChange = true;
        deferredFiles.push(...changes);
        pendingPrismaRestart = false;
        console.log(`  ⏸️  Agent active, deferring restart (${deferredFiles.length} files queued)`);
        startDeferredCheckInterval();
        return;
      }

      if (pendingPrismaRestart) {
        pendingPrismaRestart = false;
        console.log('  Prisma schema changed, performing full restart with DB sync...');
        await restartBackend().catch((err) => {
          console.error('❌ Full restart failed:', err.message || err);
        });
      } else {
        await hotRestartBackend();
      }
    }, 500);
  }

  // 各ディレクトリ/ファイルを監視
  for (const target of watchDirs) {
    const fullPath = path.join(BACKEND_DIR, target);
    if (!fs.existsSync(fullPath)) continue;

    try {
      const stat = fs.statSync(fullPath);
      const options = stat.isDirectory() ? { recursive: true } : {};

      const watcher = fs.watch(fullPath, options, (eventType, filename) => {
        // ディレクトリの場合はfilename付き、ファイルの場合はtarget自体
        const changedFile = filename || target;
        handleChange(changedFile);
      });

      watcher.on('error', (err) => {
        console.error(`  File watcher error for ${target}:`, err.message);
      });

      fileWatchers.push(watcher);
    } catch (err) {
      console.warn(`  Could not watch ${target}: ${err.message}`);
    }
  }

  // prisma ディレクトリも監視
  const prismaDir = path.join(BACKEND_DIR, 'prisma');
  if (fs.existsSync(prismaDir)) {
    try {
      const watcher = fs.watch(prismaDir, { recursive: true }, (eventType, filename) => {
        if (filename) handleChange(filename);
      });
      watcher.on('error', (err) => {
        console.error(`  File watcher error for prisma/:`, err.message);
      });
      fileWatchers.push(watcher);
    } catch (err) {
      console.warn(`  Could not watch prisma/: ${err.message}`);
    }
  }

  console.log(`📂 File watcher started (watching ${fileWatchers.length} targets in backend)`);
}

/**
 * Pin the PRIMARY git checkout to the development theme's branch BEFORE starting
 * the backend. The dev backend runs whatever branch this checkout is on, so when
 * an agent (or anything) leaves it on a stale feature branch, a restart silently
 * runs old code (observed: backend ran an agent's bugfix branch, missing recent
 * develop fixes). Target = RAPITAS_PRIMARY_BRANCH, defaulting to the rapitas
 * self-theme's defaultBranch ('develop'). Set the env to follow a theme whose
 * defaultBranch differs.
 *
 * Safe by design: only auto-switches when the working tree is CLEAN; with
 * uncommitted work it ABORTS startup with a clear message instead of clobbering.
 */
function ensurePrimaryBranch() {
  const target = process.env.RAPITAS_PRIMARY_BRANCH || 'develop';
  let current;
  try {
    current = execSync('git rev-parse --abbrev-ref HEAD', {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    }).trim();
  } catch (err) {
    // Not a git repo / git unavailable — don't block dev startup. Warn loudly.
    console.warn(`⚠️  Could not determine the git branch (${err.message}); skipping branch pin.`);
    return;
  }

  if (current === target) {
    console.log(`✅ Primary checkout on '${target}' (dev backend will run it).`);
    return;
  }

  const dirty =
    execSync('git status --porcelain', { cwd: REPO_ROOT, encoding: 'utf8' }).trim().length > 0;

  if (dirty) {
    console.error(
      `\n❌ Primary checkout is on '${current}', not '${target}', and has UNCOMMITTED changes.\n` +
        `   Refusing to start so uncommitted work is never clobbered.\n` +
        `   Commit/stash, then 'git checkout ${target}' and re-run.\n` +
        `   (Override the expected branch with RAPITAS_PRIMARY_BRANCH.)`,
    );
    process.exit(1);
  }

  console.log(`🔀 Primary checkout was on '${current}'; switching to '${target}' (clean tree).`);
  try {
    execSync(`git checkout ${target}`, { cwd: REPO_ROOT, stdio: 'inherit' });
  } catch (err) {
    console.error(`❌ Failed to switch to '${target}': ${err.message}. Fix manually and re-run.`);
    process.exit(1);
  }
}

/**
 * 起動冒頭と、画面の「再起動」（backend の exit 75）で、リポジトリを upstream へ
 * fast-forward し、結果を表示する（再起動での取り込みは #1563）。
 * 判断と git 操作は dev-pull.cjs が持ち、ここは呼び出しと表示だけ。
 * プルできない理由（未コミット変更・分岐・接続不可など）は表示して続行する。
 *
 * @param {'launch' | 'restart'} trigger - 取り込みのきっかけ。dev_pull 行に残す
 */
async function pullLatestOnLaunch(trigger = 'launch') {
  const enabled = isPullEnabled(args, process.env);
  if (enabled) console.log('\nChecking for new commits (git pull --ff-only)...');
  await recordPullOnLaunch({
    trigger,
    pull: () => pullOnLaunch({ repoRoot: REPO_ROOT, enabled }),
    appendDevEvent: (name, fields) => devSessionLog.appendDevEvent(name, fields),
    onResult: (result) => {
      const { level, lines } = describePull(result);
      for (const line of lines) (level === 'warn' ? console.warn : console.log)(line);
    },
    onError: (reason) =>
      log.warn(`[dev-pull] unexpected failure, starting with the current code: ${reason}`),
  });
}

async function main() {
  // CI環境では実行しない
  if (process.env.CI === 'true' || process.env.CI === '1') {
    console.log('CI environment detected. Skipping dev server startup.');
    process.exit(0);
  }

  // 開発バックエンドはこのチェックアウトのブランチで動くため、テーマのデフォルト
  // ブランチに固定してから起動する（古いブランチで動く事故を防ぐ）。
  ensurePrimaryBranch();

  // 主ブランチに固定した直後、依存同期・DB準備・サーバー起動より前に最新を取り込む。
  // 先に入れることで、後段の dep-sync／tauri-rebuild／.next キャッシュ判定が
  // 新しい HEAD とロックファイルに対して働く。失敗しても起動は止めない。
  await pullLatestOnLaunch();

  // 前回実行が終了ハンドラを通らずに終わった場合の、記録済みバックエンド/
  // フロントエンドPIDのターゲットkill。ポート/netstatヒューリスティックより先に、
  // 確実な情報からクリーンアップする。
  cleanupPreviousBackendPidFile();
  cleanupPreviousFrontendPidFile();

  // エージェントゾンビプロセスのクリーンアップ（ポート解放前に実行）
  console.log('\nCleaning up agent zombie processes...');
  cleanupAgentPidFiles();

  // 残留 bun プロセスの安全 kill (Prisma DLL ロック対策)
  // ※ ポート kill 後に行うと LISTEN してない bun (テスト・スクリプト orphan) を取り逃すため、
  //   ポート確保より先に実行する。
  killStrayBunProcesses();
  killStrayPlaywrightWorkers();
  killStrayBackendHelpers();

  // ポートのクリーンアップ（前回クラッシュ時のゾンビプロセス対策）
  console.log('\nChecking ports...');
  actualBackendPort = await ensurePortAvailable(BACKEND_PORT);
  actualFrontendPort = await ensurePortAvailable(FRONTEND_PORT);

  // Reclaim the local-LLM sidecar port so a llama-server orphaned by a previous
  // crash/restart (which keeps a CPU core busy) is killed before we start again.
  if (isPortListening(LLAMA_SERVER_PORT)) {
    console.log(`  Port ${LLAMA_SERVER_PORT} (llama-server) in use, killing leftover...`);
    forceKillAllOnPort(LLAMA_SERVER_PORT);
  }

  // Before Prisma generate and the first spawn: both run against node_modules.
  if (!runDependencySync('startup')) process.exit(1);

  // syncDatabaseAndGenerateClient が EPERM で失敗した場合、bun が再び DLL を握っている
  // 可能性があるので 1 度だけリトライする。
  try {
    syncDatabaseAndGenerateClient();
  } catch (err) {
    const msg = String(err && err.message ? err.message : err);
    if (/EPERM|operation not permitted/i.test(msg)) {
      console.warn(
        '\n⚠️  Prisma generate hit EPERM (DLL locked). Retrying after extra bun kill...',
      );
      killStrayBunProcesses();
      killStrayPlaywrightWorkers();
      killStrayBackendHelpers();
      // ポートを再確保（リトライ前に何かが立ち上がった可能性）
      actualBackendPort = await ensurePortAvailable(BACKEND_PORT);
      syncDatabaseAndGenerateClient();
    } else {
      throw err;
    }
  }
  generateFrontendRegistries();
  generateRouteBarrels();
  startBackend();

  // バックエンドのヘルスチェック（ゾンビソケットへの接続を検出）。1回失敗した
  // だけで諦めて黙って続行すると、「プロセスは生きているが外部から一切到達
  // できない」壊れた状態にユーザーが気づけないまま取り残される事故になる
  // （実際に発生し、ユーザーが手動で全プロセスを終了するまで復旧しなかった）。
  // ここでは cleanup の徹底度を上げながら最大3回まで試行し、それでもダメなら
  // 正直に状況を報告する。
  const MAX_STARTUP_HEALTH_RETRIES = 2; // 初回 + 最大2回リトライ = 最大3回試行
  let backendReady = await waitForBackendReady(actualBackendPort);
  for (
    let retryAttempt = 1;
    !backendReady && retryAttempt <= MAX_STARTUP_HEALTH_RETRIES;
    retryAttempt++
  ) {
    log.warn(
      `Backend not responding (cleanup attempt ${retryAttempt}/${MAX_STARTUP_HEALTH_RETRIES})...`,
    );
    // 徹底度を毎回上げる: 1回目は対象を絞ったゾンビkillのみ、2回目以降は
    // ポート上の全プロセス＋rapitas関連の残留bunプロセスまで広く一掃する
    // （狭いkillだけでは、LISTENING状態のまま残るゴーストソケットを取り
    // こぼす — killZombieSocketOwners は CLOSE_WAIT/FIN_WAIT2/TIME_WAIT の
    // ソケットしか対象にしないため）。
    killZombieSocketOwners(actualBackendPort);
    if (retryAttempt >= 2) {
      forceKillAllOnPort(actualBackendPort);
      killStrayBunProcesses();
      killStrayPlaywrightWorkers();
      killStrayBackendHelpers();
    }
    await stopBackendCompletely();
    actualBackendPort = await ensurePortAvailable(BACKEND_PORT);
    startBackend();
    backendReady = await waitForBackendReady(actualBackendPort, retryAttempt >= 2 ? 20000 : 15000);
  }
  if (!backendReady) {
    log.error(
      'Backend is still not reachable after multiple cleanup attempts. ' +
        'This usually means a Windows-level ghost/orphaned socket is still routing ' +
        'connections to a dead process (a known OS TCP-stack quirk). Closing ALL ' +
        'node/bun processes (Task Manager) and restarting this command usually ' +
        'resolves it; a full Windows restart is the last resort. Continuing to ' +
        'start the frontend, but it will show connection errors until the backend ' +
        'is actually reachable.',
    );
  }

  // 二重LISTEN検証: ヘルスチェックが通っても、死んだ旧PID名義のゴーストLISTENが
  // 併存していると接続が確率的に死側へ吸われ「たまにタイムアウトする半死状態」に
  // なる(2026-08-06/07 実測)。健康"そう"に見えるからこそ、ここで明示的に検出して
  // 大声で知らせる — サイレントな半死が一番高くつく。
  if (backendReady) {
    try {
      // getListeningPids returns a Set (dedupe); Set has no .filter — convert
      // to an array first. Without this the whole check silently no-ops via
      // the catch below on every single startup (confirmed 2026-09-19: this
      // ghost-socket detector, added after the 2026-08-06/07 incident, has
      // never actually run since getListeningPids was later changed from an
      // array to a Set).
      const listenPids = [...getListeningPids(actualBackendPort)];
      const alive = listenPids.filter((pid) => isProcessRunning(pid));
      const dead = listenPids.filter((pid) => !isProcessRunning(pid));
      if (dead.length > 0 || alive.length > 1) {
        log.error(
          `⚠️  DOUBLE-LISTEN DETECTED on port ${actualBackendPort}: ` +
            `${listenPids.length} LISTEN owner(s) (alive: ${alive.join(',') || 'none'} / dead: ${dead.join(',') || 'none'}). ` +
            'Connections will INTERMITTENTLY hang while the ghost entry survives. ' +
            'A full Windows restart is the only known reliable fix for the dead-owner case.',
        );
        if (dead.length > 0) {
          captureGhostSocketDiagnostics(actualBackendPort, dead[0]);
        }
      }
    } catch (dlErr) {
      log.warn(`Double-LISTEN check failed (non-fatal): ${dlErr.message}`);
    }
  }

  // フロントエンドを起動。直前に、ブランチ切替/マージで不整合になった .next を
  // 必要時のみ自動削除し、起動後の再コンパイル CPU 張り付きを未然に防ぐ。
  maybeClearStaleNextCache();
  startFrontendProcess();

  // Next.js opens :3000 before it compiles anything, so the banner used to
  // claim a screen that was still unreachable for the whole first compile.
  // Wait for a real response before saying the frontend is up.
  await waitForFrontendReady({
    port: actualFrontendPort,
    timeoutMs: FRONTEND_READY_TIMEOUT_MS,
    log: { info: (m) => console.log(m), warn: (m) => log.warn(m) },
  });

  console.log(
    `\n🖥️  Development mode: Backend :${actualBackendPort}, Frontend :${actualFrontendPort}`,
  );
  console.log('ℹ️  Changes will be reflected via hot reload (no rebuild needed)');

  // フロントエンド dev サーバーのメモリ肥大化を監視し、閾値超過で自動リサイクルする
  startFrontendWatchdog();
  // フロントが死んだ／LISTEN しなくなった時に戻す(#1230)。上の watchdog は生存中の
  // プロセスしか見ないため、プロセス消滅はこれでしか拾えない。
  startFrontendLiveness();

  // Rust 変更を拾っていたら Tauri シェルを再ビルドする。
  // NOTE: await しない。cargo build は分単位でかかり、ここで待つと
  // エージェントの生命線である backend の利用開始をその分遅らせる。
  // 自己再起動(exit 75)で backend が落ちても dev.js は生き残るので、
  // 再起動を起こしたそのイベント自体をこのビルドが越えられる。
  kickTauriRebuild('startup');

  // --watch モード時は fs.watch ベースのファイル監視を開始
  if (useWatch) {
    startFileWatcher();
  }
}

/**
 * フロントエンド dev サーバーの自動リサイクル機構
 *
 * NOTE: Next.js dev サーバーは長時間稼働すると HMR/コンパイルキャッシュが蓄積して
 * ヒープが肥大化し、git のブランチ切替やマージで大量ファイルが一括変更されると、
 * 肥大ヒープ上で再コンパイルが走って GC スラッシングに陥り CPU を恒常的に張り付かせる
 * (実測: 184h 稼働で 6.5GB / 1 コア換算 350%)。RSS が閾値を超えたフロントエンドのみを
 * リサイクルすることで、バックエンド(:3001、エージェントの生命線)に触れず再発を防ぐ。
 */
// NOTE: 既定では無効(0)。純粋な RSS 閾値だけだと、このアプリの正常な初回コンパイルの
// ピーク(実測 約5GB)が閾値を超え、watchdog がコンパイル途中の frontend を kill→再起動する
// リサイクルループに陥って逆に CPU を張り付かせる事故が起きた。有効化する場合は
// RAPITAS_FRONTEND_RSS_LIMIT_MB に「コンパイルピークより十分高い値(推奨 6144 以上)」を設定し、
// 必ず下の uptime ガードと併用すること。
const FRONTEND_RSS_LIMIT_MB = Number(process.env.RAPITAS_FRONTEND_RSS_LIMIT_MB || 0);
// uptime ガード: 起動からこの時間を超えるまでは絶対にリサイクルしない。初回コンパイルの
// 一時的な高 RSS(分オーダー)を、長時間稼働による肥大(時間オーダー)と確実に区別するため。
const FRONTEND_MIN_UPTIME_MS = Number(
  process.env.RAPITAS_FRONTEND_MIN_UPTIME_MS || 6 * 60 * 60 * 1000,
);
const FRONTEND_WATCHDOG_INTERVAL_MS = 60_000;
// 連続超過回数。瞬間的なコンパイルスパイクでの誤リサイクルを防ぐ。
const FRONTEND_WATCHDOG_BREACH_LIMIT = 2;
let frontendWatchdogTimer = null;
let frontendBreachCount = 0;
// フロントエンドを spawn した時刻(uptime ガード用)。startFrontendProcess で更新。
let frontendStartedAt = 0;
let isFrontendRestarting = false;

// ---- CPU スピン watchdog(既定 ON) ----
// RSS watchdog と違い CPU スピンは「持続時間」で正当なコンパイルと確実に区別できる:
// 初回コンパイルも大規模 HMR も数分で終わるが、stale .next 起因の GC スラッシングは
// 何十分でも 1 コアを張り付かせ続ける(実測: 71-81% を 10 分以上)。誤検知時の
// コストもリサイクル 1 回(再コンパイル 1-2 分)で安全なので、こちらは既定で有効。
const FRONTEND_CPU_WATCHDOG_ENABLED =
  process.env.RAPITAS_FRONTEND_CPU_WATCHDOG !== '0' &&
  process.env.RAPITAS_FRONTEND_CPU_WATCHDOG !== 'false';
// 1 コア換算の使用率(%)。60 秒サンプル毎にこの値以上なら「スピンの疑い」1 回。
const FRONTEND_CPU_SPIN_PCT = Number(process.env.RAPITAS_FRONTEND_CPU_SPIN_PCT || 60);
// 連続超過サンプル数。60 秒 × 10 = 10 分持続で確定(コンパイルはここまで続かない)。
const FRONTEND_CPU_SPIN_BREACHES = Number(process.env.RAPITAS_FRONTEND_CPU_SPIN_BREACHES || 10);
// 起動直後の初回コンパイルを判定対象から外す uptime ガード。
const FRONTEND_CPU_MIN_UPTIME_MS = 10 * 60 * 1000;
let frontendCpuBreachCount = 0;
// 前回サンプルの累積 CPU 秒(デルタ計算用)。リサイクル/取得失敗で null に戻す。
let frontendCpuLastSample = null;

// .next-build-ref: 最後に .next をビルドした git HEAD を記録するマーカー。
// .next 自体ではなく gitignore 済みの .data 配下に置くことで、.next を削除しても残り、
// 次回起動時の「HEAD が変わったか」の比較対象になる(PRISMA_PREPARE_STAMP と同じ方式)。
const NEXT_BUILD_REF_FILE = path.join(DESKTOP_DATA_DIR, '.next-build-ref');

/**
 * 起動時に古い .next キャッシュを必要な場合だけ削除する。
 *
 * NOTE: .next キャッシュは git のブランチ切替/マージ/pull/rebase で大量ファイルが一括変更
 * されると新しいツリーと不整合になり、肥大ヒープ上の再コンパイルが GC スラッシングを起こして
 * CPU を恒常的に張り付かせる(memory: stale .next cache CPU peg)。手動復旧手順「.next 削除→
 * 再起動」を自動化する: git HEAD が前回ビルドから変化していたら .next と node_modules/.cache
 * を削除する。HEAD 不変(=通常のファイル編集や HMR では HEAD は動かない)なら消さないので、
 * 通常の再起動は従来どおり高速。RAPITAS_NEXT_AUTOCLEAN=0 で無効化できる。
 *
 * @param {boolean} force HEAD 比較を省略して無条件に削除する(CPU スピン検知時 —
 *   HEAD が動いていなくてもキャッシュ破損の実績があるため) / 強制削除フラグ
 */
function maybeClearStaleNextCache(force = false) {
  if (
    !force &&
    (process.env.RAPITAS_NEXT_AUTOCLEAN === '0' || process.env.RAPITAS_NEXT_AUTOCLEAN === 'false')
  ) {
    return;
  }

  let head = '';
  try {
    head = execSync('git rev-parse HEAD', {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    }).trim();
  } catch {
    // git が使えない(非 git/CI 環境など) → fail-open。誤って毎回 .next を消さない。
    // ただし force(スピン確定)時は git 有無に関係なく削除に進む。
    if (!force) return;
  }
  if (!head && !force) return;

  const writeRef = () => {
    if (!head) return; // 基準が取れない時はマーカーを触らない
    try {
      fs.mkdirSync(DESKTOP_DATA_DIR, { recursive: true });
      fs.writeFileSync(NEXT_BUILD_REF_FILE, head);
    } catch {
      /* マーカー書き込み失敗は致命的でない(次回また比較し直すだけ) */
    }
  };

  const nextDir = path.join(FRONTEND_DIR, '.next');
  // .next が無ければ消すものは無い。基準 ref だけ記録しておく。
  if (!fs.existsSync(nextDir)) {
    writeRef();
    return;
  }

  let lastRef = '';
  try {
    lastRef = fs.readFileSync(NEXT_BUILD_REF_FILE, 'utf8').trim();
  } catch {
    /* マーカー無し → 初回扱いで下のクリアに進む(安全側) */
  }

  // HEAD が前回ビルドと一致 → キャッシュは整合。消さずに高速起動。
  if (!force && lastRef && lastRef === head) return;

  console.log(
    force
      ? '🧹 Force-clearing .next cache (frontend CPU spin detected)...'
      : `🧹 git HEAD changed since last frontend build (${lastRef.slice(0, 7) || 'none'} → ${head.slice(0, 7)}); clearing stale .next cache to prevent CPU spin...`,
  );
  try {
    fs.rmSync(nextDir, { recursive: true, force: true });
  } catch (err) {
    console.log(
      `   ⚠️  Failed to remove .next (${err.message}); continuing — next dev will rebuild.`,
    );
  }
  // node_modules/.cache も合わせて削除(stale .next cache CPU peg の復旧手順と同じ)。
  try {
    fs.rmSync(path.join(FRONTEND_DIR, 'node_modules', '.cache'), {
      recursive: true,
      force: true,
    });
  } catch {
    /* 無ければ無視 */
  }
  writeRef();
}

/**
 * フロントエンド(pnpm run dev → next dev)プロセスを spawn する。
 * 起動時とリサイクル時の両方から呼ばれる。
 */
function startFrontendProcess() {
  frontend = spawn('pnpm', ['run', 'dev'], {
    cwd: FRONTEND_DIR,
    stdio: 'inherit',
    shell: true,
    env: devOwner.buildOwnedEnv(
      {
        ...process.env,
        PORT: String(actualFrontendPort),
        // 127.0.0.1, NOT "localhost": a `localhost` target made the webview try
        // [::1]:3001 first, and Windows silently drops that SYN (no RST), so
        // every API call paid the ~200-300ms happy-eyeballs fallback — the
        // "notifications load slowly" symptom (2026-09-06, measured 210ms vs
        // 1ms connect). The IP literal makes writes from the localhost:3000
        // page Sec-Fetch-Site: cross-site; createCrossSiteGuard() (middleware/
        // local-auth.ts) now accepts those when the Origin is allow-listed, so
        // POST/PUT/PATCH/DELETE keep working. Changing this value changes the
        // deps-hash and clears the .next cache once (dev-with-cache-check.js).
        NEXT_PUBLIC_API_BASE_URL: `http://127.0.0.1:${actualBackendPort}`,
      },
      ownerToken(),
    ),
  });
  devOwner.recordSpawnIdentitySync(frontend);
  frontend.on('error', (err) => console.error('Frontend error:', err));
  // NOTE: Bound to THIS child: restartFrontend kills the old one right before
  // spawning, and its late 'exit' must not mark the replacement dead (#1230).
  const child = frontend;
  frontendExited = false;
  child.on('exit', (code, signal) => {
    if (frontend !== child) return;
    frontendExited = true;
    if (!isCleaningUp && !isFrontendRestarting) {
      log.warn(`Frontend dev server exited (code ${code}, signal ${signal ?? 'none'}).`);
    }
  });
  frontendStartedAt = Date.now();
  if (frontend.pid) writeFrontendPidFile(frontend.pid);
}

/**
 * フロントエンドツリーの PID 一覧・合計 RSS(MB)・合計 CPU 秒を、
 * PowerShell **1回** の呼び出しで取得する (Windows 専用)。
 *
 * NOTE: 以前は子孫探索を PID ごとの `queryWin32Processes(ParentProcessId=...)`
 * で行っており、1 tick あたり PowerShell を 11 回起動していた(実測: 子孫9 +
 * RSS 1 + CPU 1)。PowerShell の起動は AMSI スクリプトスキャンを伴うため
 * Defender(MsMpEng) に極めて高くつく — 実測 2026-08-24、毎秒4回の起動で
 * MsMpEng が 4.9% → 32.6% に上昇した(git.exe は毎秒28回でも 13.2%)。
 * このバーストが60秒ごとに走るのが「Antimalware が時々重い」の正体だった。
 * スナップショットは1回だけ取り、BFS と集計は JS 側で行う。
 *
 * @param {number} rootPid 起点PID / ツリーの根
 * @returns {{pids:number[], rssMb:number, cpuSeconds:number}|null} 失敗時 null
 */
function getFrontendTreeStats(rootPid) {
  const script =
    'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,WorkingSetSize,KernelModeTime,UserModeTime | ConvertTo-Json -Compress';
  let out = '';
  try {
    out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'ignore'],
      timeout: 15000,
    });
  } catch {
    return null;
  }
  let rows;
  try {
    const parsed = JSON.parse((out || '').trim() || '[]');
    rows = Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    return null;
  }

  const byPid = new Map();
  const childrenByParent = new Map();
  for (const r of rows) {
    const pid = Number(r.ProcessId);
    if (!Number.isInteger(pid)) continue;
    const ppid = Number(r.ParentProcessId);
    byPid.set(pid, r);
    if (!childrenByParent.has(ppid)) childrenByParent.set(ppid, []);
    childrenByParent.get(ppid).push(pid);
  }

  const pids = [];
  const seen = new Set();
  const queue = [rootPid];
  while (queue.length) {
    const pid = queue.shift();
    if (seen.has(pid) || !byPid.has(pid)) continue;
    seen.add(pid);
    pids.push(pid);
    for (const child of childrenByParent.get(pid) || []) {
      if (!seen.has(child)) queue.push(child);
    }
  }
  if (!pids.length) return null;

  let bytes = 0;
  let hundredNs = 0;
  for (const pid of pids) {
    const r = byPid.get(pid);
    bytes += Number(r.WorkingSetSize) || 0;
    // KernelModeTime/UserModeTime は 100ns 単位 → 1e7 で秒に換算。
    hundredNs += (Number(r.KernelModeTime) || 0) + (Number(r.UserModeTime) || 0);
  }
  return {
    pids,
    rssMb: Math.round(bytes / (1024 * 1024)),
    cpuSeconds: hundredNs / 1e7,
  };
}

/**
 * フロントエンド dev サーバーのみを再起動する。バックエンド(:3001)には一切触れない。
 *
 * @param {string} reason リサイクル理由(ログ用) / リサイクルのトリガー理由
 * @param {{ forceClearCache?: boolean }} [opts] forceClearCache: HEAD 不変でも
 *   .next を無条件削除する(スピン検知時) / キャッシュ強制削除オプション
 */
async function restartFrontend(reason, opts = {}) {
  if (isFrontendRestarting) return;
  isFrontendRestarting = true;
  try {
    console.log(`\n🔄 Recycling frontend dev server (reason: ${reason})...`);
    killProcessTree(frontend);
    sleepSync(1000);
    // フロントエンドポートのみ確実に解放(バックエンドポートは対象外)
    if (isPortListening(actualFrontendPort)) {
      forceKillAllOnPort(actualFrontendPort);
    }
    // リサイクルは常にキャッシュ整合性を確認してから起動する。放置すると
    // 「プロセスは新しいがキャッシュは腐ったまま」でスピンが再発する
    // (2026-08-05 の実例: 再起動しても 70%+ が続き .next 手動削除で解消)。
    maybeClearStaleNextCache(opts.forceClearCache === true);
    startFrontendProcess();
    frontendBreachCount = 0;
    frontendCpuBreachCount = 0;
    frontendCpuLastSample = null;
    // Same reason as the startup wait: a recycle also leaves the screen
    // unreachable for a full recompile, and announcing it as recycled before
    // it serves anything is what sends someone to an unreachable page.
    await waitForFrontendReady({
      port: actualFrontendPort,
      timeoutMs: FRONTEND_READY_TIMEOUT_MS,
      log: { info: (m) => console.log(m), warn: (m) => log.warn(m) },
    });
    console.log(`✅ Frontend dev server recycled on :${actualFrontendPort} (backend untouched).`);
  } finally {
    isFrontendRestarting = false;
  }
}

/**
 * RSS watchdog の 1 サンプル分の判定(有効時のみ呼ばれる)。
 */
function checkFrontendRss(stats) {
  // uptime ガード: 起動直後の初回コンパイル(高 RSS だが一過性)を絶対に kill しない。
  // これが無いと閾値を下回れない大規模コンパイルで永久リサイクルループに陥る。
  if (Date.now() - frontendStartedAt < FRONTEND_MIN_UPTIME_MS) {
    return;
  }
  const rss = stats ? stats.rssMb : 0;
  if (rss <= 0) return; // 取得失敗時は判定をスキップ
  if (rss >= FRONTEND_RSS_LIMIT_MB) {
    frontendBreachCount += 1;
    console.log(
      `⚠️  Frontend RSS ${rss}MB ≥ ${FRONTEND_RSS_LIMIT_MB}MB (breach ${frontendBreachCount}/${FRONTEND_WATCHDOG_BREACH_LIMIT}).`,
    );
    if (frontendBreachCount >= FRONTEND_WATCHDOG_BREACH_LIMIT) {
      restartFrontend('memory-threshold').catch((err) =>
        console.error('❌ Frontend auto-recycle failed:', err.message || err),
      );
    }
  } else if (frontendBreachCount > 0) {
    frontendBreachCount = 0; // 閾値を下回ったらカウンタをリセット
  }
}

/**
 * CPU スピン watchdog の 1 サンプル分の判定(有効時のみ呼ばれる)。
 * ツリー累積 CPU 秒のデルタから 1 コア換算使用率を計算し、閾値以上が
 * 規定回数「連続」したらキャッシュ強制削除つきでリサイクルする。
 */
function checkFrontendCpuSpin(stats) {
  if (Date.now() - frontendStartedAt < FRONTEND_CPU_MIN_UPTIME_MS) {
    frontendCpuLastSample = null; // 起動直後はベースラインも捨てる
    return;
  }
  if (!stats) {
    frontendCpuLastSample = null; // 取得失敗 → デルタ計算をリセット
    return;
  }
  const cpuSeconds = stats.cpuSeconds;
  const prev = frontendCpuLastSample;
  frontendCpuLastSample = { cpuSeconds, at: Date.now() };
  if (!prev) return; // 初回サンプルはベースラインのみ

  const elapsedSec = (Date.now() - prev.at) / 1000;
  if (elapsedSec <= 0) return;
  // プロセス入れ替わりで累積値が下がった場合はベースラインを取り直す。
  const deltaSec = cpuSeconds - prev.cpuSeconds;
  if (deltaSec < 0) return;
  const pctOfOneCore = (deltaSec / elapsedSec) * 100;

  if (pctOfOneCore >= FRONTEND_CPU_SPIN_PCT) {
    frontendCpuBreachCount += 1;
    console.log(
      `⚠️  Frontend CPU ${Math.round(pctOfOneCore)}% of one core sustained (breach ${frontendCpuBreachCount}/${FRONTEND_CPU_SPIN_BREACHES}).`,
    );
    if (frontendCpuBreachCount >= FRONTEND_CPU_SPIN_BREACHES) {
      // スピン確定 = キャッシュ破損の実績あり。HEAD が動いていなくても強制削除。
      restartFrontend('cpu-spin', { forceClearCache: true }).catch((err) =>
        console.error('❌ Frontend auto-recycle failed:', err.message || err),
      );
    }
  } else if (frontendCpuBreachCount > 0) {
    frontendCpuBreachCount = 0; // 一度でも平常値に戻ったら「持続」ではない
  }
}

/**
 * フロントエンドの健全性を定期監視し、異常時に自動リサイクルする。
 * - CPU スピン監視(既定 ON、RAPITAS_FRONTEND_CPU_WATCHDOG=0 で無効化)
 * - RSS 監視(既定 OFF、RAPITAS_FRONTEND_RSS_LIMIT_MB ≥ 6144 で有効化)
 */
function startFrontendWatchdog() {
  if (frontendWatchdogTimer) return;
  const rssEnabled = FRONTEND_RSS_LIMIT_MB > 0;
  if (!rssEnabled) {
    console.log(
      'ℹ️  Frontend memory watchdog disabled (set RAPITAS_FRONTEND_RSS_LIMIT_MB ≥ 6144 to enable).',
    );
  } else {
    console.log(
      `🩺 Frontend memory watchdog active (limit ${FRONTEND_RSS_LIMIT_MB}MB after ${Math.round(
        FRONTEND_MIN_UPTIME_MS / 3_600_000,
      )}h uptime, ${FRONTEND_WATCHDOG_BREACH_LIMIT} consecutive breaches → recycle).`,
    );
  }
  if (FRONTEND_CPU_WATCHDOG_ENABLED) {
    console.log(
      `🩺 Frontend CPU-spin watchdog active (≥${FRONTEND_CPU_SPIN_PCT}% of one core for ${FRONTEND_CPU_SPIN_BREACHES} consecutive minutes → clear .next + recycle).`,
    );
  }
  if (!rssEnabled && !FRONTEND_CPU_WATCHDOG_ENABLED) return;

  frontendWatchdogTimer = setInterval(() => {
    if (isCleaningUp || isFrontendRestarting || !frontend || !frontend.pid) {
      return;
    }
    // One snapshot per tick, shared by both checks — see getFrontendTreeStats
    // for why PowerShell launches are the expensive part.
    const stats = getFrontendTreeStats(frontend.pid);
    if (rssEnabled) checkFrontendRss(stats);
    if (FRONTEND_CPU_WATCHDOG_ENABLED) checkFrontendCpuSpin(stats);
  }, FRONTEND_WATCHDOG_INTERVAL_MS);
}

// ---- Liveness (#1230) ----
// Set by the spawned child's 'exit'; see startFrontendProcess.
let frontendExited = false;
let frontendLivenessTimer = null;
// One netstat per tick; the decision itself lives in frontend-liveness.cjs.
const FRONTEND_LIVENESS_INTERVAL_MS = 30_000;

/**
 * Bring the frontend back when it has died or stopped listening — the case the
 * RSS/CPU watchdog cannot see, because it only inspects a living process.
 * Disable with RAPITAS_FRONTEND_LIVENESS=0.
 */
function startFrontendLiveness() {
  if (frontendLivenessTimer) return;
  if (process.env.RAPITAS_FRONTEND_LIVENESS === '0') {
    console.log('ℹ️  Frontend liveness check disabled (RAPITAS_FRONTEND_LIVENESS=0).');
    return;
  }
  const cfg = {
    ...LIVENESS_DEFAULTS,
    graceMs: Math.max(LIVENESS_DEFAULTS.graceMs, FRONTEND_READY_TIMEOUT_MS),
  };
  let state = initialLiveness();
  console.log(
    `🩺 Frontend liveness check active (every ${FRONTEND_LIVENESS_INTERVAL_MS / 1000}s on :${actualFrontendPort}).`,
  );
  frontendLivenessTimer = setInterval(() => {
    const busy = isCleaningUp || isFrontendRestarting || dependencySyncBlocked;
    const decision = nextLiveness(
      state,
      {
        now: Date.now(),
        startedAt: frontendStartedAt,
        listening: busy ? true : isPortListening(actualFrontendPort),
        exited: frontendExited,
        busy,
      },
      cfg,
    );
    state = decision.state;
    if (decision.action === 'restart') {
      log.warn(`Frontend is down (${decision.reason}) — restarting it; backend untouched.`);
      restartFrontend(decision.reason).catch((err) =>
        console.error('❌ Frontend liveness restart failed:', err.message || err),
      );
    } else if (decision.action === 'report') {
      log.warn(
        `Frontend process exited but :${actualFrontendPort} is held by another process — not touching it.`,
      );
    } else if (decision.action === 'give-up') {
      log.error(
        `Frontend keeps dying: ${cfg.maxRestarts} restarts within ${cfg.windowMs / 60000} min. Stopped retrying — check its output above and restart dev.js.`,
      );
    }
  }, FRONTEND_LIVENESS_INTERVAL_MS);
}

// プロセス終了時のクリーンアップ
let isCleaningUp = false;
// Set when dev.js backs off because another instance's backend has an active
// agent: nothing was spawned by us, so cleanup must not touch any port owner.
let preserveRunningServers = false;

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
  if (isCleaningUp) return;
  isCleaningUp = true;
  if (preserveRunningServers) {
    console.log(
      '  Leaving the running backend/frontend untouched (active agent on another instance).',
    );
    return;
  }

  // フロントエンド監視タイマーを停止(クリーンアップ中のリサイクル発火を防止)
  if (frontendWatchdogTimer) {
    clearInterval(frontendWatchdogTimer);
    frontendWatchdogTimer = null;
  }
  if (frontendLivenessTimer) {
    clearInterval(frontendLivenessTimer);
    frontendLivenessTimer = null;
  }

  // ファイルウォッチャーを先に閉じてリスタート競合を防止
  for (const watcher of fileWatchers) {
    try {
      watcher.close();
    } catch {}
  }
  fileWatchers = [];

  console.log('\nStopping development servers...');
  // NOTE: Identity-verified kills share a 4 s budget (a closing console gives
  // the exit handler ~5 s). Past it, only our own child handles are used; the
  // servers' owner watch cleans up whatever is left (task 1575).
  const { exceeded } = devOwner.withKillBudget(devOwner.CLEANUP_KILL_BUDGET_MS, cleanupSyncSteps);
  if (exceeded) {
    console.warn('  Kill budget exceeded — stopping our own child handles only.');
    for (const child of [backend, frontend]) {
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
  if (isPortListening(actualBackendPort)) {
    console.log('  Step 0: Requesting graceful shutdown via HTTP...');
    const shutdownOk = tryGracefulShutdownSync(actualBackendPort);
    if (shutdownOk) {
      // シャットダウンAPIはリスニングソケットを即座に閉じるので、十分に待つ
      // バックエンドがグレースフルに終了するまで最大4秒待機
      console.log('  Waiting for backend to complete graceful shutdown...');
      sleepSync(4000);
      if (!isPortListening(actualBackendPort)) {
        console.log('  Backend shut down gracefully, port released.');
        // フロントエンドも停止
        killProcessTree(frontend);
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
  killProcessTree(backend, 'dev-cleanup', OWN_BACKEND);
  killProcessTree(frontend);

  // 子プロセスkill後、ソケット解放を少し待つ
  sleepSync(1000);

  // Step 2: ポートベースで残存プロセスを停止（子プロセスkillで漏れた孫プロセス対策）
  console.log('  Step 2: Ensuring ports are released...');

  const portsToClean = new Set([
    actualBackendPort,
    actualFrontendPort,
    BACKEND_PORT,
    FRONTEND_PORT,
    LLAMA_SERVER_PORT,
  ]);

  for (const port of portsToClean) {
    // CLOSE_WAIT/FIN_WAIT_2 のゾンビソケット所有プロセスもkill
    killZombieSocketOwners(port);
    if (isPortListening(port)) {
      console.log(`  Port ${port} still in use, force killing...`);
      forceKillAllOnPort(port);
    }
  }

  // Step 3: 最終確認 - まだ残っている場合は個別PIDを直接killして待機
  console.log('  Step 3: Final verification...');
  let allClean = true;
  for (const port of portsToClean) {
    if (isPortListening(port)) {
      allClean = false;
      const pids = getListeningPids(port);
      for (const pid of pids) {
        try {
          // ツリーではなく PID のみ（ツリー停止が失敗した場合の補完）
          forceKillPid(pid, own('dev-cleanup', `cleanup-direct ${port}`));
          console.log(`  Direct-killed PID ${pid} on port ${port}`);
        } catch {}
      }
      sleepSync(1000);
      if (isPortListening(port)) {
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

// NOTE: These only RECORD. The handlers below keep owning the exit, so the
// cleanup order is unchanged. SIGHUP/SIGBREAK (a closing console window on
// Windows) had no handler at all, and adding one here would suppress Node's
// default termination — so each one cleans up and exits exactly like SIGINT.
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => devSessionLog.appendDevEvent('dev_signal', { signal }));
}
for (const signal of ['SIGHUP', 'SIGBREAK']) {
  process.on(signal, () => {
    devSessionLog.appendDevEvent('dev_signal', { signal });
    cleanupSync();
    process.exit(0);
  });
}
// A hard kill runs none of this; the heartbeat is what covers that case.
process.on('uncaughtException', (err) => {
  devSessionLog.appendDevEvent('dev_uncaught', {
    message: String(err && err.message),
    stack: String(err && err.stack),
  });
  console.error('Uncaught exception in dev.js:', err);
  process.exit(1);
});

process.on('SIGINT', () => {
  cleanupSync();
  process.exit(0);
});
process.on('SIGTERM', () => {
  cleanupSync();
  process.exit(0);
});
process.on('exit', (code) => {
  devSessionLog.appendDevEvent('dev_exit', { code });
  // exit イベントでは非同期処理不可なので同期的にクリーンアップ
  // SIGINT/SIGTERM で既にクリーンアップ済みなら isCleaningUp=true でスキップされる
  cleanupSync();
});

// 未処理のPromise拒否でクラッシュしないようにする
process.on('unhandledRejection', (reason) => {
  devSessionLog.appendDevEvent('dev_unhandled_rejection', { reason: String(reason) });
  console.error('Unhandled rejection in dev.js:', reason);
  // クラッシュせずにログのみ出力
});

if (stopOnly) {
  // `npm run stop`: 起動は一切行わず、rapitas関連の全プロセスを強制停止するのみ。
  // cleanupSync() は port ベースの kill を含むため、このプロセス自身が何も
  // spawn していなくても、別ターミナルで動いている前回の dev.js インスタンスの
  // バックエンド/フロントエンドを正しく発見して停止できる。
  console.log('🛑 Stopping all rapitas dev processes (--stop)...');
  cleanupSync();
  console.log('✅ Done. All rapitas dev processes should now be stopped.');
  process.exit(0);
} else {
  main().catch((err) => {
    console.error('Failed to start development servers:', err);
    process.exit(1);
  });
}
