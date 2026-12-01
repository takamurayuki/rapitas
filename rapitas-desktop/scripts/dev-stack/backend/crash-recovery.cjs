'use strict';
/**
 * backend/crash-recovery
 *
 * Decides what to do when the backend exits: restart on request, recover from a
 * crash, or give up. It owns the crash count; start.cjs does the spawning.
 */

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

/** 再起動後、ポートで待ち受けているか確かめるまでの猶予。 */
const BACKEND_LIVENESS_GRACE_MS = 45000;

/**
 * @param {object} deps - state, log, waitForPortRelease, startBackend,
 *   restartBackend, runDependencySync, verifyBackendListening, notifyBackendDown /
 *   共有状態・ログ・起動と再起動と通知の関数
 * @returns {object} handleExit, getCrashCount, resetCrashes / exit ハンドラとクラッシュ回数
 */
function createCrashRecovery(deps) {
  const { state, log, waitForPortRelease, startBackend, restartBackend } = deps;
  const { runDependencySync, verifyBackendListening, notifyBackendDown } = deps;
  let crashTimestamps = [];

  /** @param {number|null} code - Backend exit code, null for a signal / 終了コード */
  function handleExit(code) {
    if (state.isCleaningUp) return; // cleanup中の終了は無視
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
    if (code === 0 && !state.isBackendRestarting) {
      log.warn('Backend exited with code 0 without a restart request — not restarting it.');
    }

    if (code !== 0) recover(code);
  }

  /** Counts one crash, then schedules a recovery or gives up. */
  function recover(code) {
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
      state.backend = null;
      setTimeout(async () => {
        // ポートが解放されるのを待つ
        try {
          await waitForPortRelease(state.actualBackendPort, 5000);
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

  return {
    handleExit,
    getCrashCount: () => crashTimestamps.length,
    resetCrashes: () => {
      crashTimestamps = [];
    },
  };
}

module.exports = { createCrashRecovery, MAX_CRASH_RETRIES };
