'use strict';
/**
 * cpu-spin
 *
 * Decides when a frontend dev server that keeps burning CPU gets recycled, and
 * runs one watchdog sample. It does not collect the numbers (process-sampler)
 * or perform the recycle (dev.js).
 */

// Four samples 150 s apart is 10 minutes of spinning: a legitimate compile
// does not run that long, a stale .next cache does.
const CPU_SPIN_DEFAULTS = Object.freeze({
  intervalMs: 150_000,
  breaches: 4,
  // Percent of one core.
  pct: 60,
  // Keeps the initial compile out of the judgement.
  minUptimeMs: 10 * 60 * 1000,
});

/**
 * Defaults with the two supported environment overrides applied.
 *
 * @param {Record<string, string | undefined>} env - Process environment / 環境変数
 * @returns {typeof CPU_SPIN_DEFAULTS} Effective settings / 有効な設定
 */
function cpuSpinConfig(env) {
  return {
    ...CPU_SPIN_DEFAULTS,
    pct: Number(env.RAPITAS_FRONTEND_CPU_SPIN_PCT || CPU_SPIN_DEFAULTS.pct),
    breaches: Number(env.RAPITAS_FRONTEND_CPU_SPIN_BREACHES || CPU_SPIN_DEFAULTS.breaches),
  };
}

/** @returns {{breaches: number, last: {cpuSeconds: number, at: number} | null}} */
function initialCpuSpin() {
  return { breaches: 0, last: null };
}

/**
 * Judge one sample of the frontend tree's cumulative CPU time.
 *
 * @param {ReturnType<typeof initialCpuSpin>} state - Carried between samples / 前回までの状態
 * @param {{now: number, startedAt: number, cpuSeconds: number | null}} obs
 *   - `cpuSeconds` is null when sampling failed / 観測値
 * @param {typeof CPU_SPIN_DEFAULTS} [cfg] - Thresholds / しきい値
 * @returns {{state: ReturnType<typeof initialCpuSpin>, action: 'none'|'restart', pct?: number}}
 *   `pct` is set when this sample breached / 次の状態と動作
 */
function nextCpuSpin(state, obs, cfg = CPU_SPIN_DEFAULTS) {
  if (obs.now - obs.startedAt < cfg.minUptimeMs || obs.cpuSeconds === null) {
    return { state: { ...state, last: null }, action: 'none' };
  }
  const last = { cpuSeconds: obs.cpuSeconds, at: obs.now };
  const elapsedSec = state.last ? (obs.now - state.last.at) / 1000 : 0;
  // A total that shrank means a process left the tree: take a new baseline.
  if (elapsedSec <= 0 || obs.cpuSeconds < state.last.cpuSeconds) {
    return { state: { ...state, last }, action: 'none' };
  }
  const pct = ((obs.cpuSeconds - state.last.cpuSeconds) / elapsedSec) * 100;
  // 旧実装と同じ比較にし、数値でないしきい値を超過扱いにしない。
  if (!(pct >= cfg.pct)) return { state: { breaches: 0, last }, action: 'none' };
  const breaches = state.breaches + 1;
  return {
    state: { breaches, last },
    action: breaches >= cfg.breaches ? 'restart' : 'none',
    pct,
  };
}

/**
 * Build the function dev.js runs on each watchdog interval. One sample serves
 * both the RSS and the CPU check.
 *
 * @param {object} deps - Collaborators / 依存
 * @param {{sample: (pid: number) => Promise<{cpuSeconds: number} | null>}} deps.sampler
 * @param {() => {skip: boolean, child: unknown, pid: number, startedAt: number}} deps.observe
 *   - Current dev.js state / dev.js の現在の状態
 * @param {typeof CPU_SPIN_DEFAULTS} deps.cfg - Thresholds / しきい値
 * @param {boolean} deps.cpuEnabled - Whether CPU is judged / CPU 判定の有効化
 * @param {(stats: object | null) => void} [deps.onStats] - RSS check / RSS 判定
 * @param {() => void} deps.onSpin - Recycles the frontend / 再起動
 * @param {(message: string) => void} [deps.log] - Breach log / 超過のログ
 * @param {() => number} [deps.now] - Clock / 時刻
 * @returns {(() => Promise<void>) & {reset: () => void}} One sample; `reset`
 *   forgets the history after a recycle / 1回分の確認
 */
function createWatchdogTick({
  sampler,
  observe,
  cfg,
  cpuEnabled,
  onStats = () => {},
  onSpin,
  log = console.log,
  now = Date.now,
}) {
  let state = initialCpuSpin();
  let inFlight = false;
  // True once the frontend that was being sampled is gone or going.
  const stale = (child) => {
    const current = observe();
    return current.skip || current.child !== child;
  };
  const tick = async () => {
    if (inFlight) return;
    const before = observe();
    if (before.skip) return;
    inFlight = true;
    try {
      const stats = await sampler.sample(before.pid);
      if (stale(before.child)) return;
      onStats(stats);
      // The RSS check may have just started a recycle.
      if (!cpuEnabled || stale(before.child)) return;
      const decision = nextCpuSpin(
        state,
        { now: now(), startedAt: before.startedAt, cpuSeconds: stats ? stats.cpuSeconds : null },
        cfg,
      );
      state = decision.state;
      if (decision.pct !== undefined) {
        log(
          `⚠️  Frontend CPU ${Math.round(decision.pct)}% of one core sustained (breach ${state.breaches}/${cfg.breaches}).`,
        );
      }
      if (decision.action === 'restart') onSpin();
    } finally {
      inFlight = false;
    }
  };
  tick.reset = () => {
    state = initialCpuSpin();
  };
  return tick;
}

module.exports = {
  CPU_SPIN_DEFAULTS,
  cpuSpinConfig,
  initialCpuSpin,
  nextCpuSpin,
  createWatchdogTick,
};
