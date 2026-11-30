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
const { backendHandleAfterStop, backendStartRetryPlan } = require('./ghost-socket-recovery.cjs');
const devStack = require('./dev-stack/index.cjs');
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
  if (hasListenEntry(actualBackendPort) && getListeningPids(actualBackendPort).size === 0) {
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
      if (hasListenEntry(actualFrontendPort)) forceKillAllOnPort(actualFrontendPort);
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
