/**
 * owner-watch
 *
 * Lets a server launched by dev.js notice that dev.js is gone (or that its PID
 * now belongs to another process) and clean up after itself. Not responsible
 * for the cleanup itself; the caller's `onGone` does that.
 *
 * Why: on Windows a parent's death does not stop its children. On 2026-11-27
 * dev.js was force-killed with its terminal and the backend, agent worker and
 * Next.js dev server kept running with no owner.
 */
'use strict';

/** Environment variable that carries `<pid>:<birth>:<exe>` of the owning dev.js. */
const OWNER_ENV = 'RAPITAS_DEV_OWNER';
const OWNER_WATCH_INTERVAL_MS = 10_000;
/**
 * A live PID is confirmed against the process table only on every Nth tick.
 * The table read is a PowerShell/WMI call (~0.8 s CPU each); asking the OS
 * whether the PID exists costs nothing. A reused PID is still caught, at most
 * N ticks later (2026-12-07: these reads were 6/min per watcher under 100% CPU).
 */
const IDENTITY_CHECK_EVERY = 6;

/**
 * Ask the OS whether a PID exists, without spawning anything.
 *
 * @param {number} pid - Process id / PID
 * @returns {boolean} False only when the OS says no such process / 存在しないと OS が答えたときだけ false
 */
function probePidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: it exists but belongs to someone we may not signal.
    return !(err && err.code === 'ESRCH');
  }
}

/**
 * Whether a freshly read identity is still the owner: birth within 1 s
 * (UTC ticks) and the same executable basename. Same rule as verified-kill.
 *
 * @param {{birth: string, exe?: string}} owner - Recorded owner / 記録した持ち主
 * @param {{birth: string, exe?: string}} current - Current process / 今のプロセス
 * @returns {boolean} True when it is the same process / 同じプロセスなら true
 */
function sameProcess(owner, current) {
  if (!/^\d+$/.test(String(owner.birth)) || !/^\d+$/.test(String(current.birth))) return false;
  const d = BigInt(owner.birth) - BigInt(current.birth);
  if ((d < 0n ? -d : d) > 10_000_000n) return false;
  const norm = (e) =>
    String(e || '')
      .toLowerCase()
      .split(/[\\/]/)
      .pop()
      .replace(/\.exe$/, '');
  return !owner.exe || norm(owner.exe) === norm(current.exe);
}

/**
 * Encode an owner identity for the environment.
 *
 * @param {{pid: number, birth: string}} owner - Owner identity / 持ち主の身元
 * @returns {string} Token / トークン
 */
function formatOwnerToken(owner) {
  return `${owner.pid}:${owner.birth}:${String(owner.exe || '').replace(/[:\s]/g, '')}`;
}

/**
 * Decode an owner token; anything malformed means "no owner".
 *
 * @param {string | undefined} raw - Token / トークン
 * @returns {{pid: number, birth: string} | null} Owner / 持ち主
 */
function parseOwnerToken(raw) {
  const m = /^(\d+):(\d+):([^:\s]+)$/.exec(String(raw || '').trim());
  if (!m) return null;
  const pid = Number(m[1]);
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  return { pid, birth: m[2], exe: m[3] };
}

/**
 * Read the owner and remove it from the environment, so processes this one
 * starts (agents, runtime-smoke backends in worktrees) do not inherit it and
 * start watching dev.js themselves.
 *
 * @param {Record<string, string | undefined>} [env] - Environment / 環境変数
 * @returns {{pid: number, birth: string} | null} Owner / 持ち主
 */
function takeOwnerFromEnv(env = process.env) {
  const raw = env[OWNER_ENV];
  delete env[OWNER_ENV];
  return parseOwnerToken(raw);
}

/**
 * Build a child environment that carries the owner token. dev.js calls this for
 * every backend start, so an automatic restart (exit 75) keeps the same owner.
 *
 * @param {Record<string, string | undefined>} base - Environment to extend / 元の環境
 * @param {string | null} token - Owner token, or null when unknown / トークン
 * @returns {Record<string, string | undefined>} New environment / 新しい環境
 */
function buildOwnedEnv(base, token) {
  const env = { ...base };
  if (token) env[OWNER_ENV] = token;
  else delete env[OWNER_ENV];
  return env;
}

function defaultSchedule(fn, ms) {
  const timer = setInterval(fn, ms);
  if (timer && typeof timer.unref === 'function') timer.unref();
  return () => clearInterval(timer);
}

/**
 * Poll the owner and call `onGone` once it is absent or reused twice in a row.
 * Read failures (timeouts) are not counted, so a slow PowerShell never stops a
 * healthy server.
 *
 * @param {object} opts - Options / オプション
 * @param {{pid: number, birth: string}} opts.owner - Owner identity / 持ち主の身元
 * @param {(pid: number) => Promise<{birth: string} | null>} opts.readIdentity - Reader / 身元の読み取り
 * @param {(reason: string) => (void | Promise<void>)} opts.onGone - Cleanup / 後片付け
 * @param {(pid: number) => boolean} [opts.isAlive] - Spawn-free existence probe; when given, the table is read only on every IDENTITY_CHECK_EVERY-th live tick / 起動を伴わない存在確認
 * @param {number} [opts.intervalMs] - Poll interval / 周期
 * @param {number} [opts.missesToGone] - Consecutive misses required / 必要な連続観測回数
 * @param {(fn: () => void, ms: number) => () => void} [opts.schedule] - Scheduler / スケジューラ
 * @returns {{tick: () => Promise<void>, stop: () => void, misses: () => number}} Handle / 操作
 */
function createOwnerWatch(opts) {
  const { owner, readIdentity, onGone, isAlive } = opts;
  const missesToGone = opts.missesToGone ?? 2;
  let misses = 0;
  let liveTicks = 0;
  let stopped = false;
  let busy = false;
  let cancel = () => {};
  const stop = () => {
    stopped = true;
    cancel();
  };
  const tick = async () => {
    if (stopped || busy) return;
    busy = true;
    try {
      let current;
      const alive = isAlive ? isAlive(owner.pid) : true;
      // A pending miss (a reused PID seen once) is confirmed on the very next tick.
      if (isAlive && alive && misses === 0 && liveTicks++ % IDENTITY_CHECK_EVERY !== 0) return;
      if (!alive) {
        current = null;
      } else {
        try {
          current = await readIdentity(owner.pid);
        } catch {
          return;
        }
      }
      // Same rule as a kill: birth within 1 s and the same executable.
      const reused = !!current && !sameProcess(owner, current);
      if (!current || reused) misses++;
      else misses = 0;
      if (misses >= missesToGone && !stopped) {
        stop();
        await onGone(reused ? 'owner-pid-reused' : 'owner-gone');
      }
    } finally {
      busy = false;
    }
  };
  cancel = (opts.schedule || defaultSchedule)(() => {
    void tick();
  }, opts.intervalMs ?? OWNER_WATCH_INTERVAL_MS);
  return { tick, stop, misses: () => misses };
}

module.exports = {
  OWNER_ENV,
  OWNER_WATCH_INTERVAL_MS,
  IDENTITY_CHECK_EVERY,
  probePidAlive,
  formatOwnerToken,
  parseOwnerToken,
  sameProcess,
  takeOwnerFromEnv,
  buildOwnedEnv,
  createOwnerWatch,
};
