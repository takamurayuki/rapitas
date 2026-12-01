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
const { execSync } = require('child_process');
const path = require('path');
const fs = require('fs');
const { waitForFrontendReady, DEFAULT_TIMEOUT_MS } = require('./wait-for-frontend-ready.cjs');
const { createDevSessionLog } = require('./dev-session-log.cjs');
const { probePortListening } = require('./frontend-watch/index.cjs');
const devStack = require('./dev-stack/index.cjs');
const { createBackendControl } = require('./dev-stack/backend/index.cjs');
const { createFrontendControl } = require('./dev-stack/frontend/index.cjs');
const { createFileWatcher, createShutdown } = require('./dev-stack/lifecycle/index.cjs');
const { hasListenEntry, getListeningPids, isProcessRunning } = devStack;
const { waitForPortRelease, waitForBackendReady, tryGracefulShutdownSync } = devStack;
const { createProcessIdentity, createStrayHelperKillers, createGhostSocket } = devStack;
const { createPortKillers, createPortFreer, createPidFiles } = devStack;
const { createStrayBunKillers, createPrismaPrepare } = devStack;
// NOTE: Every force-kill below goes through the identity-verified kill (task 1575).
const devOwner = require('./dev-owner.cjs');
const { killProcessTree: killChildTree } = devOwner;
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
// theme advance が最大 18 秒まで劣化した。restartFrontend の再起動中フラグ
// （dev-stack/frontend/process.cjs）と同じ形で片方だけを通す。
let isBackendRestarting = false;
let frontend = null;
let actualBackendPort = BACKEND_PORT;
let actualFrontendPort = FRONTEND_PORT;
let isHotRestarting = false;
let lastRestartCompletedAt = 0;
// Set when a dependency sync failed: the liveness check must not bring the
// frontend back on the tree that failed to install.
let dependencySyncBlocked = false;
// プロセス終了時のクリーンアップ中か。cleanupSync（dev-stack/lifecycle/shutdown.cjs）が立てる。
// NOTE: Declared here, ahead of the factories below, so none of them can reach
// it before it exists (it used to sit after them, next to cleanupSync).
let isCleaningUp = false;
// Set when dev.js backs off because another instance's backend has an active
// agent: nothing was spawned by us, so cleanup must not touch any port owner.
let preserveRunningServers = false;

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

// NOTE: Backend start/stop/restart live in dev-stack/backend/ (task 1655); the
// frontend, file watcher and exit cleanup in dev-stack/frontend/ and lifecycle/
// (task 1656). They read and write the variables above only through these
// accessors, at the time of use, never a copy taken when they are built.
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
// Only the frontend start writes `frontend` and only cleanupSync writes
// `isCleaningUp`; everything else here is read at the time of use.
const stackState = {
  get frontend() {
    return frontend;
  },
  set frontend(value) {
    frontend = value;
  },
  get isCleaningUp() {
    return isCleaningUp;
  },
  set isCleaningUp(value) {
    isCleaningUp = value;
  },
  get preserveRunningServers() {
    return preserveRunningServers;
  },
  get dependencySyncBlocked() {
    return dependencySyncBlocked;
  },
  get backend() {
    return backend;
  },
  get actualBackendPort() {
    return actualBackendPort;
  },
  get actualFrontendPort() {
    return actualFrontendPort;
  },
};
// NOTE: Built before createBackendControl, which takes restartFrontend and
// frontendNextCacheIsStale when it is built; a destructured const is not hoisted.
const {
  startFrontendProcess,
  restartFrontend,
  maybeClearStaleNextCache,
  frontendNextCacheIsStale,
  startFrontendWatchdog,
  startFrontendLiveness,
  stopFrontendMonitors,
} = createFrontendControl({
  state: stackState,
  log,
  repoRoot: REPO_ROOT,
  frontendDir: FRONTEND_DIR,
  dataDir: DESKTOP_DATA_DIR,
  frontendReadyTimeoutMs: FRONTEND_READY_TIMEOUT_MS,
  ownerToken,
  killProcessTree,
  sleepSync,
  hasListenEntry,
  forceKillAllOnPort,
  writeFrontendPidFile,
  isPortListening,
});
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
const { startFileWatcher, closeFileWatchers } = createFileWatcher({
  state: backendState,
  backendDir: BACKEND_DIR,
  isAgentExecutionActive,
  restartBackend,
  hotRestartBackend,
});
// Built before the signal handlers below, which call cleanupSync.
const { cleanupSync } = createShutdown({
  own,
  ownBackendPolicy: OWN_BACKEND,
  state: stackState,
  backendPort: BACKEND_PORT,
  frontendPort: FRONTEND_PORT,
  llamaServerPort: LLAMA_SERVER_PORT,
  sleepSync,
  killProcessTree,
  stopFrontendMonitors,
  closeFileWatchers,
  cleanupAgentPidFiles,
  killStrayBunProcesses,
  killStrayPlaywrightWorkers,
  killStrayBackendHelpers,
  hasListenEntry,
  tryGracefulShutdownSync,
  killZombieSocketOwners,
  forceKillAllOnPort,
  getListeningPids,
  removeBackendPidFile,
  removeFrontendPidFile,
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
