'use strict';
/**
 * frontend/watchdog
 *
 * Watches the living frontend's RSS and CPU and recycles it when either runs
 * away. A frontend that has died is liveness.cjs's case.
 */
const frontendWatch = require('../../frontend-watch/index.cjs');

/**
 * フロントエンド dev サーバーの自動リサイクル機構
 *
 * NOTE: Next.js dev サーバーは長時間稼働すると HMR/コンパイルキャッシュが蓄積して
 * ヒープが肥大化し、git のブランチ切替やマージで大量ファイルが一括変更されると、
 * 肥大ヒープ上で再コンパイルが走って GC スラッシングに陥り CPU を恒常的に張り付かせる
 * (実測: 184h 稼働で 6.5GB / 1 コア換算 350%)。RSS が閾値を超えたフロントエンドのみを
 * リサイクルすることで、バックエンド(:3001、エージェントの生命線)に触れず再発を防ぐ。
 *
 * @param {object} deps - state, fe, log, restartFrontend (late-bound), and the
 *   test-only overrides env, timers, createProcessSampler, createWatchdogTick /
 *   共有状態・画面だけの状態・再起動・テスト用の差し替え
 * @returns {object} startFrontendWatchdog, reset, stopTimer, stopSampler /
 *   監視の開始・リセット・停止
 */
function createFrontendWatchdog(deps) {
  const { state, fe, log, restartFrontend } = deps;
  const env = deps.env || process.env;
  const timers = deps.timers || {
    setInterval: (fn, ms) => setInterval(fn, ms),
    clearInterval: (id) => clearInterval(id),
  };
  const createProcessSampler = deps.createProcessSampler || frontendWatch.createProcessSampler;
  const createWatchdogTick = deps.createWatchdogTick || frontendWatch.createWatchdogTick;

  // NOTE: 既定では無効(0)。純粋な RSS 閾値だけだと、このアプリの正常な初回コンパイルの
  // ピーク(実測 約5GB)が閾値を超え、watchdog がコンパイル途中の frontend を kill→再起動する
  // リサイクルループに陥って逆に CPU を張り付かせる事故が起きた。有効化する場合は
  // RAPITAS_FRONTEND_RSS_LIMIT_MB に「コンパイルピークより十分高い値(推奨 6144 以上)」を設定し、
  // 必ず下の uptime ガードと併用すること。
  const FRONTEND_RSS_LIMIT_MB = Number(env.RAPITAS_FRONTEND_RSS_LIMIT_MB || 0);
  // uptime ガード: 起動からこの時間を超えるまでは絶対にリサイクルしない。初回コンパイルの
  // 一時的な高 RSS(分オーダー)を、長時間稼働による肥大(時間オーダー)と確実に区別するため。
  const FRONTEND_MIN_UPTIME_MS = Number(env.RAPITAS_FRONTEND_MIN_UPTIME_MS || 6 * 60 * 60 * 1000);
  // 連続超過回数。瞬間的なコンパイルスパイクでの誤リサイクルを防ぐ。
  const FRONTEND_WATCHDOG_BREACH_LIMIT = 2;
  let frontendWatchdogTimer = null;
  let frontendBreachCount = 0;

  // ---- CPU スピン watchdog(既定 ON) ----
  // RSS watchdog と違い CPU スピンは「持続時間」で正当なコンパイルと確実に区別できる:
  // 初回コンパイルも大規模 HMR も数分で終わるが、stale .next 起因の GC スラッシングは
  // 何十分でも 1 コアを張り付かせ続ける(実測: 71-81% を 10 分以上)。誤検知時の
  // コストもリサイクル 1 回(再コンパイル 1-2 分)で安全なので、こちらは既定で有効。
  const FRONTEND_CPU_WATCHDOG_ENABLED =
    env.RAPITAS_FRONTEND_CPU_WATCHDOG !== '0' && env.RAPITAS_FRONTEND_CPU_WATCHDOG !== 'false';
  // 間隔・回数・しきい値は frontend-watch/cpu-spin.cjs。
  const FRONTEND_CPU_SPIN = frontendWatch.cpuSpinConfig(env);
  // NOTE: PowerShell の起動は AMSI スキャンを伴い高くつくため、1 つを起動したまま使う。
  // The sampler starts PowerShell lazily, on its first sample, not here.
  const frontendSampler = createProcessSampler({ log: { warn: (m) => log.warn(m) } });
  // 1 回の取得を RSS 監視と CPU スピン監視で共有する。
  const frontendWatchdogTick = createWatchdogTick({
    sampler: frontendSampler,
    cfg: FRONTEND_CPU_SPIN,
    cpuEnabled: FRONTEND_CPU_WATCHDOG_ENABLED,
    observe: () => ({
      skip: state.isCleaningUp || fe.isFrontendRestarting || !state.frontend || !state.frontend.pid,
      child: state.frontend,
      pid: state.frontend?.pid,
      startedAt: fe.frontendStartedAt,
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

  /**
   * RSS watchdog の 1 サンプル分の判定(有効時のみ呼ばれる)。
   */
  function checkFrontendRss(stats) {
    // uptime ガード: 起動直後の初回コンパイル(高 RSS だが一過性)を絶対に kill しない。
    // これが無いと閾値を下回れない大規模コンパイルで永久リサイクルループに陥る。
    if (Date.now() - fe.frontendStartedAt < FRONTEND_MIN_UPTIME_MS) {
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

    frontendWatchdogTimer = timers.setInterval(frontendWatchdogTick, FRONTEND_CPU_SPIN.intervalMs);
  }

  /** Forgets past breaches after a restart; same order as before the move. */
  function reset() {
    frontendBreachCount = 0;
    frontendWatchdogTick.reset();
  }

  function stopTimer() {
    if (frontendWatchdogTimer) {
      timers.clearInterval(frontendWatchdogTimer);
      frontendWatchdogTimer = null;
    }
  }

  function stopSampler() {
    frontendSampler.stop();
  }

  return { startFrontendWatchdog, reset, stopTimer, stopSampler };
}

module.exports = { createFrontendWatchdog };
