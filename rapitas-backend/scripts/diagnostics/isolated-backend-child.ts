/**
 * isolated-backend-child
 *
 * Runs the real backend (server-entry.ts, loaded by absolute path) inside a
 * process that ends itself after `--ttl <seconds>` and prints its
 * own CPU every 10 seconds. Started only by profile-isolated-run.ts, with a
 * cwd outside any git checkout and an allow-listed environment.
 */
import { resolve } from 'node:path';
import { computeSelfCpuPercent } from '../../services/system/cpu-usage-monitor';
import { armSelfExit, formatCpuLine, parseTtlArg } from './isolated-env';

const CPU_WINDOW_MS = 10_000;
const GRACE_MS = 20_000;

const ttlSeconds = parseTtlArg(process.argv);
if (ttlSeconds === null) {
  console.error('[isolated-child] --ttl <positive integer seconds> is required; refusing to start');
  process.exit(2);
}

// NOTE: Graceful stop through the backend's own SIGINT handler, then a forced
// exit as insurance — an agent cannot kill processes, so the child must end
// even if shutdown hangs.
armSelfExit({
  ttlMs: ttlSeconds * 1000,
  graceMs: GRACE_MS,
  setTimer: (fn, ms) => setTimeout(fn, ms),
  emitStop: () => {
    console.log('[isolated-child] TTL reached; emitting SIGINT');
    process.emit('SIGINT');
  },
  exit: (code) => process.exit(code),
});

let lastUsage = process.cpuUsage();
let lastAt = performance.now();
const cpuTimer = setInterval(() => {
  const usage = process.cpuUsage();
  const at = performance.now();
  const pct = computeSelfCpuPercent(lastUsage, usage, at - lastAt);
  if (pct !== null) console.log(formatCpuLine(pct, at - lastAt));
  lastUsage = usage;
  lastAt = at;
}, CPU_WINDOW_MS);
cpuTimer.unref?.();

console.log(`[isolated-child] pid=${process.pid} cwd=${process.cwd()} ttl=${ttlSeconds}s`);
await import(resolve(import.meta.dir, '../../server-entry.ts'));
