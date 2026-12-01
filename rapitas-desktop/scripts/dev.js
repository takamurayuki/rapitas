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
 *     に記録する（dev-stack/ghost-socket.cjs 参照）。発生時点でプロセスは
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
const { spawn, execSync } = require('child_process');
const path = require('path');
const fs = require('fs');
const { waitForFrontendReady, DEFAULT_TIMEOUT_MS } = require('./wait-for-frontend-ready.cjs');
const { createDevSessionLog } = require('./dev-session-log.cjs');
const { LIVENESS_DEFAULTS } = require('./frontend-liveness.cjs');
const {
  probePortListening,
  createLivenessTick,
  holdFrontendDown,
  cpuSpinConfig,
  createWatchdogTick,
  createProcessSampler,
} = require('./frontend-watch/index.cjs');
const devStack = require('./dev-stack/index.cjs');
const { createBackendControl } = require('./dev-stack/backend/index.cjs');
const { hasListenEntry, getListeningPids, isProcessRunning } = devStack;
const { waitForPortRelease, waitForBackendReady, tryGracefulShutdownSync } = devStack;
const { createProcessIdentity, createStrayHelperKillers, createGhostSocket } = devStack;
const { createPortKillers, createPortFreer, createPidFiles } = devStack;
const { createStrayBunKillers, createPrismaPrepare } = devStack;
// NOTE: Every force-kill below goes through the identity-verified kill (task 1575).
const devOwner = require('./dev-owner.cjs');
const { forceKillPid, killProcessTree: killChildTree } = devOwner;
// Only the restart, exit cleanup and port-freeing paths may stop our own backend.
const OWN_BACKEND = devOwner.ALLOW_OWN_BACKEND;
const own = (source, reason, extra) => ({ source, backendPolicy: OWN_BACKEND, reason, ...extra });
const { maybeRebuildTauri } = require('./tauri-rebuild.cjs');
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
 * ポートが接続を受け付けるかを TCP 接続で確認する(定期監視用。プロセスを起動しない)
 */
function isPortListening(port) {
  return probePortListening(port);
}

// ─── プロセス管理ユーティリティ ───

// NOTE: Ports, strays, ghost sockets and PID files live in dev-stack/ (task 1609).

/**
 * プロセスツリーごとクリーンに終了させる。
 * NOTE: 本体は dev-owner.cjs（task 1575）。spawn 時刻の幅で PID がまだ自分の子か
 * 確かめ、起動時刻の順に木を辿る。確かめられなければ子のハンドルで止める。
 */
function killProcessTree(childProcess, source = 'dev:child-tree', backendPolicy) {
  killChildTree(childProcess, { source, backendPolicy });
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
// Set when a dependency sync failed: the liveness check must not bring the
// frontend back on the tree that failed to install.
let dependencySyncBlocked = false;

// ─── dev-stack wiring ───
// NOTE: The shared state stays here: the modules read the live handles through
// these getters, and dev.js alone decides (own) what may stop our backend.
// A destructured const is not hoisted — nothing above may call these.
const getBackend = () => backend;
const getFrontend = () => frontend;
const { isRapitasOwnedProcess } = createProcessIdentity({ getBackend, getFrontend });
const { killStrayBackendHelpers, killOrphanWorktreeTrees } = createStrayHelperKillers({
  own,
  getBackend,
});
const { killGhostHandleHolders, captureGhostSocketDiagnostics } = createGhostSocket({
  log,
  logFile: GHOST_SOCKET_LOG_FILE,
  killOrphanWorktreeTrees,
});
const { killZombieSocketOwners, forceKillAllOnPort } = createPortKillers({
  own,
  sleepSync,
  isRapitasOwnedProcess,
  killGhostHandleHolders,
  captureGhostSocketDiagnostics,
});
const { ensurePortAvailable } = createPortFreer({
  own,
  sleepSync,
  backendPort: BACKEND_PORT,
  forceStop,
  isAgentExecutionActive,
  markPreserveRunningServers: () => {
    preserveRunningServers = true;
  },
  isRapitasOwnedProcess,
  killZombieSocketOwners,
  forceKillAllOnPort,
  killGhostHandleHolders,
  captureGhostSocketDiagnostics,
});
const {
  cleanupAgentPidFiles,
  writeBackendPidFile,
  removeBackendPidFile,
  cleanupPreviousBackendPidFile,
  writeFrontendPidFile,
  removeFrontendPidFile,
  cleanupPreviousFrontendPidFile,
} = createPidFiles({
  own,
  log,
  sleepSync,
  isRapitasOwnedProcess,
  agentPidDir: AGENT_PID_DIR,
  dataDir: DESKTOP_DATA_DIR,
  backendPidFile: BACKEND_PID_FILE,
  frontendPidFile: FRONTEND_PID_FILE,
});
const { killStrayBunProcesses, killStrayPlaywrightWorkers } = createStrayBunKillers({ own });
const { syncDatabaseAndGenerateClient } = createPrismaPrepare({
  backendDir: BACKEND_DIR,
  dataDir: DESKTOP_DATA_DIR,
  dbPath: DESKTOP_DB_PATH,
});

// NOTE: Backend start/stop/restart live in dev-stack/backend/ (task 1655). They
// read and write the variables above only through these accessors, at the time
// of use: some (isCleaningUp) do not exist yet while the control is built.
const backendState = {
  get backend() {
    return backend;
  },
  set backend(value) {
    backend = value;
  },
  get isBackendRestarting() {
    return isBackendRestarting;
  },
  set isBackendRestarting(value) {
    isBackendRestarting = value;
  },
  get isHotRestarting() {
    return isHotRestarting;
  },
  set isHotRestarting(value) {
    isHotRestarting = value;
  },
  get lastRestartCompletedAt() {
    return lastRestartCompletedAt;
  },
  set lastRestartCompletedAt(value) {
    lastRestartCompletedAt = value;
  },
  get dependencySyncBlocked() {
    return dependencySyncBlocked;
  },
  set dependencySyncBlocked(value) {
    dependencySyncBlocked = value;
  },
  get isCleaningUp() {
    return isCleaningUp;
  },
  get frontend() {
    return frontend;
  },
  get actualBackendPort() {
    return actualBackendPort;
  },
  get actualFrontendPort() {
    return actualFrontendPort;
  },
};
const {
  startBackend,
  stopBackendCompletely,
  runDependencySync,
  restartBackend,
  hotRestartBackend,
} = createBackendControl({
  state: backendState,
  log,
  devSessionLog,
  useWatch,
  repoRoot: REPO_ROOT,
  backendDir: BACKEND_DIR,
  dataDir: DESKTOP_DATA_DIR,
  dbPath: DESKTOP_DB_PATH,
  ownBackendPolicy: OWN_BACKEND,
  ownerToken,
  killProcessTree,
  sleepSync,
  pullLatestOnLaunch,
  restartFrontend,
  frontendNextCacheIsStale,
  kickTauriRebuild,
  hasListenEntry,
  getListeningPids,
  forceKillAllOnPort,
  waitForPortRelease,
  writeBackendPidFile,
  removeBackendPidFile,
  killStrayBunProcesses,
  killStrayPlaywrightWorkers,
  killStrayBackendHelpers,
  syncDatabaseAndGenerateClient,
});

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

let cachedOwnerToken;
/** This dev.js's identity for the servers it starts; read once (dev-owner.cjs). */
function ownerToken() {
  if (cachedOwnerToken === undefined) cachedOwnerToken = devOwner.resolveOwnerToken();
  return cachedOwnerToken;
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
  if (hasListenEntry(LLAMA_SERVER_PORT)) {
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
// 間隔・回数・しきい値は frontend-watch/cpu-spin.cjs。
const FRONTEND_CPU_SPIN = cpuSpinConfig(process.env);
// NOTE: PowerShell の起動は AMSI スキャンを伴い高くつくため、1 つを起動したまま使う。
const frontendSampler = createProcessSampler({ log: { warn: (m) => log.warn(m) } });
// 1 回の取得を RSS 監視と CPU スピン監視で共有する。
const frontendWatchdogTick = createWatchdogTick({
  sampler: frontendSampler,
  cfg: FRONTEND_CPU_SPIN,
  cpuEnabled: FRONTEND_CPU_WATCHDOG_ENABLED,
  observe: () => ({
    skip: isCleaningUp || isFrontendRestarting || !frontend || !frontend.pid,
    child: frontend,
    pid: frontend?.pid,
    startedAt: frontendStartedAt,
  }),
  onStats: (stats) => {
    if (FRONTEND_RSS_LIMIT_MB > 0) checkFrontendRss(stats);
  },
  // スピン確定 = キャッシュ破損の実績あり。HEAD が動いていなくても強制削除。
  onSpin: () =>
    restartFrontend('cpu-spin', { forceClearCache: true }).catch((err) =>
      console.error('❌ Frontend auto-recycle failed:', err.message || err),
    ),
});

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
    const killedAt = Date.now();
    sleepSync(1000);
    // フロントエンドポートのみ確実に解放(バックエンドポートは対象外)
    if (hasListenEntry(actualFrontendPort)) {
      forceKillAllOnPort(actualFrontendPort);
    }
    // リサイクルは常にキャッシュ整合性を確認してから起動する。放置すると
    // 「プロセスは新しいがキャッシュは腐ったまま」でスピンが再発する
    // (2026-08-05 の実例: 再起動しても 70%+ が続き .next 手動削除で解消)。
    maybeClearStaleNextCache(opts.forceClearCache === true);
    // デスクトップ側が停止に気づくまで待つ。その間の終了や依存同期の失敗では起動しない。
    if (!(await holdFrontendDown(killedAt, () => isCleaningUp || dependencySyncBlocked))) return;
    startFrontendProcess();
    frontendBreachCount = 0;
    frontendWatchdogTick.reset();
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
      `🩺 Frontend CPU-spin watchdog active (≥${FRONTEND_CPU_SPIN.pct}% of one core in ${FRONTEND_CPU_SPIN.breaches} consecutive samples ${FRONTEND_CPU_SPIN.intervalMs / 1000}s apart → clear .next + recycle).`,
    );
  }
  if (!rssEnabled && !FRONTEND_CPU_WATCHDOG_ENABLED) return;

  frontendWatchdogTimer = setInterval(frontendWatchdogTick, FRONTEND_CPU_SPIN.intervalMs);
}

// ---- Liveness (#1230) ----
// Set by the spawned child's 'exit'; see startFrontendProcess.
let frontendExited = false;
let frontendLivenessTimer = null;
// One TCP connect per tick; the decision itself lives in frontend-liveness.cjs.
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
  console.log(
    `🩺 Frontend liveness check active (every ${FRONTEND_LIVENESS_INTERVAL_MS / 1000}s on :${actualFrontendPort}).`,
  );
  const tick = createLivenessTick({
    cfg,
    probe: () => isPortListening(actualFrontendPort),
    observe: () => ({
      busy: isCleaningUp || isFrontendRestarting || dependencySyncBlocked,
      child: frontend,
      startedAt: frontendStartedAt,
      exited: frontendExited,
    }),
    act: (decision) => {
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
    },
  });
  frontendLivenessTimer = setInterval(tick, FRONTEND_LIVENESS_INTERVAL_MS);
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
  frontendSampler.stop();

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
  if (hasListenEntry(actualBackendPort)) {
    console.log('  Step 0: Requesting graceful shutdown via HTTP...');
    const shutdownOk = tryGracefulShutdownSync(actualBackendPort);
    if (shutdownOk) {
      // シャットダウンAPIはリスニングソケットを即座に閉じるので、十分に待つ
      // バックエンドがグレースフルに終了するまで最大4秒待機
      console.log('  Waiting for backend to complete graceful shutdown...');
      sleepSync(4000);
      if (!hasListenEntry(actualBackendPort)) {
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
          forceKillPid(pid, own('dev-cleanup', `cleanup-direct ${port}`));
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
