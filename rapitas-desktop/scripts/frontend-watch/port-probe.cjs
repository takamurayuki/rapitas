'use strict';
/**
 * port-probe
 *
 * Tells dev.js whether the frontend port accepts connections and runs one
 * liveness check on that answer. It starts no process: `netstat | findstr`
 * every 30 seconds was four of them, around the clock.
 */
const net = require('node:net');
const { nextLiveness, initialLiveness } = require('../frontend-liveness.cjs');

// Windows can take about 2 s to refuse a closed loopback port. The probe is
// asynchronous, so waiting does not stall dev.js.
const DEFAULT_PROBE_TIMEOUT_MS = 3000;

// The desktop watcher (src-tauri/src/dev_server_wait.rs) probes every 5 s while
// the server is up and needs three misses, at worst 6.9 s, to call it gone. A
// shorter recycle would go unseen and leave the window on an error page.
const MIN_FRONTEND_DOWN_MS = 8000;

/**
 * Whether something accepts TCP connections on a port.
 *
 * @param {number} port - Port to probe / 確認するポート
 * @param {{host?: string, timeoutMs?: number, connect?: typeof net.connect}} [opts]
 *   - Target and test seams / 接続先とテスト用の差し替え
 * @returns {Promise<boolean>} False on refusal, timeout or error / 待ち受けていれば true
 */
function probePortListening(port, opts = {}) {
  // 127.0.0.1: the frontend binds there (dev-with-cache-check.js).
  const { host = '127.0.0.1', timeoutMs = DEFAULT_PROBE_TIMEOUT_MS, connect = net.connect } = opts;
  return new Promise((resolve) => {
    let socket;
    try {
      socket = connect({ port, host });
    } catch {
      resolve(false);
      return;
    }
    const settle = (listening) => {
      clearTimeout(timer);
      socket.destroy();
      resolve(listening);
    };
    const timer = setTimeout(() => settle(false), timeoutMs);
    socket.once('connect', () => settle(true));
    // `on`, not `once`: a second error without a listener would throw.
    socket.on('error', () => settle(false));
  });
}

/**
 * Build the function dev.js runs on each liveness interval.
 *
 * @param {object} deps - Collaborators / 依存
 * @param {object} deps.cfg - Thresholds for nextLiveness / しきい値
 * @param {() => {busy: boolean, child: unknown, startedAt: number, exited: boolean}} deps.observe
 *   - Current dev.js state / dev.js の現在の状態
 * @param {() => Promise<boolean>} deps.probe - Port check / ポート確認
 * @param {(decision: ReturnType<typeof nextLiveness>) => void} deps.act - Carries it out / 実行
 * @param {() => number} [deps.now] - Clock / 時刻
 * @returns {() => Promise<void>} One check / 1回分の確認
 * @throws When the probe or `act` throws; the next call still runs / 依存が失敗した場合
 */
function createLivenessTick({ cfg, observe, probe, act, now = Date.now }) {
  let state = initialLiveness();
  let inFlight = false;
  return async function livenessTick() {
    if (inFlight) return;
    inFlight = true;
    try {
      const before = observe();
      const listening = before.busy ? true : await probe();
      const after = observe();
      // A restart, cleanup or exit during the probe makes the answer describe
      // a server that is no longer the current one.
      if (
        after.child !== before.child ||
        after.exited !== before.exited ||
        after.busy !== before.busy
      ) {
        return;
      }
      const decision = nextLiveness(
        state,
        {
          now: now(),
          startedAt: after.startedAt,
          listening,
          exited: after.exited,
          busy: after.busy,
        },
        cfg,
      );
      state = decision.state;
      act(decision);
    } finally {
      inFlight = false;
    }
  };
}

/**
 * Wait out what is left of the minimum down time of a frontend recycle.
 *
 * @param {number} killedAt - When the old server was killed (epoch ms) / 停止した時刻
 * @param {{now?: () => number, sleep?: (ms: number) => Promise<unknown>}} [deps]
 *   - Test seams / テスト用の差し替え
 * @returns {Promise<void>} Resolves once the time has passed / 経過後に解決
 */
async function waitMinimumDown(killedAt, deps = {}) {
  const { now = Date.now, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) } =
    deps;
  const remaining = killedAt + MIN_FRONTEND_DOWN_MS - now();
  if (remaining > 0) await sleep(remaining);
}

/**
 * Keep the frontend down for the minimum time, then say whether to start it.
 *
 * @param {number} killedAt - When the old server was killed (epoch ms) / 停止した時刻
 * @param {() => boolean} isAborted - Read after the wait, so a cleanup that began
 *   during it counts / 待った後に読む中断条件
 * @param {Parameters<typeof waitMinimumDown>[1]} [deps] - Test seams / テスト用の差し替え
 * @returns {Promise<boolean>} False when the frontend must stay down / 起動してよければ true
 */
async function holdFrontendDown(killedAt, isAborted, deps) {
  await waitMinimumDown(killedAt, deps);
  return !isAborted();
}

module.exports = {
  probePortListening,
  createLivenessTick,
  waitMinimumDown,
  holdFrontendDown,
  MIN_FRONTEND_DOWN_MS,
};
