'use strict';
/**
 * frontend/liveness
 *
 * Brings the frontend back when it has died or stopped listening (#1230). The
 * decision itself lives in frontend-liveness.cjs; this owns its timer.
 */
const frontendWatch = require('../../frontend-watch/index.cjs');
const { LIVENESS_DEFAULTS } = require('../../frontend-liveness.cjs');

// One TCP connect per tick; the decision itself lives in frontend-liveness.cjs.
const FRONTEND_LIVENESS_INTERVAL_MS = 30_000;

/**
 * @param {object} deps - state, fe, log, isPortListening, restartFrontend
 *   (late-bound), frontendReadyTimeoutMs, and the test-only overrides env,
 *   timers, createLivenessTick / 共有状態・画面だけの状態・TCP 確認・再起動・テスト用の差し替え
 * @returns {object} startFrontendLiveness, stop / 生存確認の開始と停止
 */
function createFrontendLiveness(deps) {
  const { state, fe, log, isPortListening, restartFrontend, frontendReadyTimeoutMs } = deps;
  const env = deps.env || process.env;
  const timers = deps.timers || {
    setInterval: (fn, ms) => setInterval(fn, ms),
    clearInterval: (id) => clearInterval(id),
  };
  const createLivenessTick = deps.createLivenessTick || frontendWatch.createLivenessTick;
  let frontendLivenessTimer = null;

  /**
   * Bring the frontend back when it has died or stopped listening — the case the
   * RSS/CPU watchdog cannot see, because it only inspects a living process.
   * Disable with RAPITAS_FRONTEND_LIVENESS=0.
   */
  function startFrontendLiveness() {
    if (frontendLivenessTimer) return;
    if (env.RAPITAS_FRONTEND_LIVENESS === '0') {
      console.log('ℹ️  Frontend liveness check disabled (RAPITAS_FRONTEND_LIVENESS=0).');
      return;
    }
    const cfg = {
      ...LIVENESS_DEFAULTS,
      graceMs: Math.max(LIVENESS_DEFAULTS.graceMs, frontendReadyTimeoutMs),
    };
    console.log(
      `🩺 Frontend liveness check active (every ${FRONTEND_LIVENESS_INTERVAL_MS / 1000}s on :${state.actualFrontendPort}).`,
    );
    const tick = createLivenessTick({
      cfg,
      probe: () => isPortListening(state.actualFrontendPort),
      observe: () => ({
        busy: state.isCleaningUp || fe.isFrontendRestarting || state.dependencySyncBlocked,
        child: state.frontend,
        startedAt: fe.frontendStartedAt,
        exited: fe.frontendExited,
      }),
      act: (decision) => {
        if (decision.action === 'restart') {
          log.warn(`Frontend is down (${decision.reason}) — restarting it; backend untouched.`);
          restartFrontend(decision.reason).catch((err) =>
            console.error('❌ Frontend liveness restart failed:', err.message || err),
          );
        } else if (decision.action === 'report') {
          log.warn(
            `Frontend process exited but :${state.actualFrontendPort} is held by another process — not touching it.`,
          );
        } else if (decision.action === 'give-up') {
          log.error(
            `Frontend keeps dying: ${cfg.maxRestarts} restarts within ${cfg.windowMs / 60000} min. Stopped retrying — check its output above and restart dev.js.`,
          );
        }
      },
    });
    frontendLivenessTimer = timers.setInterval(tick, FRONTEND_LIVENESS_INTERVAL_MS);
  }

  function stop() {
    if (frontendLivenessTimer) {
      timers.clearInterval(frontendLivenessTimer);
      frontendLivenessTimer = null;
    }
  }

  return { startFrontendLiveness, stop };
}

module.exports = { createFrontendLiveness };
