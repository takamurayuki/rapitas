/**
 * cpu-profiler
 *
 * Takes one CPU profile of this backend process for a bounded number of
 * seconds and reports where the JS time went, next to the whole process's CPU
 * time and heap size. Not responsible for deciding who may call it — the route
 * does that.
 *
 * NOTE: Uses `node:inspector`'s Profiler.start/stop. Measured on Bun 1.3.13
 * (2026-12-03): it returns nodes with call frames plus sample ids, and stop()
 * really stops. `bun:jsc`'s startSamplingProfiler was rejected because it has
 * no stop, so the cost would outlive the request.
 */
import os from 'node:os';
import { computeSelfCpuPercent } from '../cpu-usage-monitor';
import {
  summarizeSamples,
  type ProfileSample,
  type FunctionShare,
  type StackShare,
} from './profile-summary';

/** Sampling interval requested from the profiler. */
export const SAMPLING_INTERVAL_MICROS = 1000;

/** What a sampler returns: normalized samples and the interval they were taken at. */
export interface SamplerResult {
  samples: ProfileSample[];
  intervalMicros: number;
}

/** Profiles this process for `seconds` and returns the samples. */
export type Sampler = (seconds: number) => Promise<SamplerResult>;

/** JSC heap figures the report carries (subset of bun:jsc heapStats()). */
export interface JscHeapStats {
  heapSize: number;
  heapCapacity: number;
  objectCount: number;
}

/** Collaborators; tests replace every one of them. */
export interface CpuProfilerDeps {
  sampler?: Sampler;
  cpuUsage?: () => NodeJS.CpuUsage;
  now?: () => number;
  heapStats?: () => Promise<JscHeapStats>;
  memoryUsage?: () => NodeJS.MemoryUsage;
  cpuCount?: () => number;
  pid?: () => number;
}

/** The report returned to the operator. */
export interface CpuProfileReport {
  pid: number;
  seconds: number;
  wallMs: number;
  process: {
    cpuMs: number;
    userMs: number;
    systemMs: number;
    percentOfOneCore: number;
    cpuCount: number;
  };
  js: {
    sampledMs: number;
    sampleCount: number;
    intervalMicros: number;
    percentOfProcessCpu: number;
  };
  gc: { available: false; reason: string; nonJsCpuMs: number; note: string };
  heap: { jsc: JscHeapStats | null; process: NodeJS.MemoryUsage };
  topFunctions: FunctionShare[];
  topStacks: StackShare[];
}

/** Thrown when a profile is requested while another one is running. */
export class CpuProfileBusyError extends Error {
  constructor() {
    super('a CPU profile is already running');
    this.name = 'CpuProfileBusyError';
  }
}

/** Minimal shape of an inspector `Profiler.stop` profile. */
export interface InspectorProfile {
  nodes: Array<{
    id: number;
    callFrame: { functionName: string; url: string; lineNumber: number };
    children?: number[];
  }>;
  samples: number[];
}

/** Shorten a file URL to a repo-relative `path:line` so the report stays readable. */
function toLocation(url: string, lineNumber: number): string {
  if (!url) return '';
  let path = url.replace(/^file:\/\/\/?/, '').replace(/\\/g, '/');
  const idx = path.lastIndexOf('rapitas-backend/');
  if (idx >= 0) path = path.slice(idx + 'rapitas-backend/'.length);
  return lineNumber >= 0 ? `${path}:${lineNumber + 1}` : path;
}

/**
 * Convert an inspector profile into normalized samples (outermost frame first).
 *
 * NOTE: Each sample stands for one interval. On Windows the sampler thread
 * wakes far less often than asked (timeDeltas of ~15ms were measured for a 1ms
 * interval), so the count under-reports JS time; shares between functions are
 * still comparable, absolute JS milliseconds are a lower bound.
 *
 * @param profile - Profile from Profiler.stop / Profiler.stop の結果
 * @param intervalMicros - Interval each sample stands for / 1標本あたりの間隔(µs)
 * @returns Normalized samples / 正規化した標本
 */
export function samplesFromInspectorProfile(
  profile: InspectorProfile,
  intervalMicros: number,
): ProfileSample[] {
  const byId = new Map(profile.nodes.map((n) => [n.id, n]));
  const parent = new Map<number, number>();
  for (const n of profile.nodes) for (const c of n.children ?? []) parent.set(c, n.id);
  const selfMs = intervalMicros / 1000;
  const out: ProfileSample[] = [];
  for (const id of profile.samples) {
    if (!byId.has(id)) continue;
    const frames: ProfileSample['frames'] = [];
    let cur: number | undefined = id;
    while (cur !== undefined) {
      const node = byId.get(cur);
      if (!node) break;
      if (node.callFrame.functionName !== '(root)') {
        frames.push({
          name: node.callFrame.functionName,
          location: toLocation(node.callFrame.url, node.callFrame.lineNumber),
        });
      }
      cur = parent.get(cur);
    }
    if (frames.length > 0) out.push({ frames: frames.reverse(), selfMs });
  }
  return out;
}

/** Interval the sampler thread is parked at once a profile ends. */
export const PARKED_INTERVAL_MICROS = 1_000_000;

/** The part of an inspector session the sampler uses. */
export interface InspectorSessionLike {
  post: (method: string, params?: object) => Promise<unknown>;
  disconnect: () => void;
}

async function openInspectorSession(): Promise<InspectorSessionLike> {
  // Imported lazily so the inspector is never touched unless a profile is asked for.
  const inspector = await import('node:inspector');
  const session = new inspector.Session();
  session.connect();
  return {
    post: (method, params = {}) =>
      new Promise((resolve, reject) =>
        session.post(method, params, (err, res) => (err ? reject(err) : resolve(res))),
      ),
    disconnect: () => session.disconnect(),
  };
}

/**
 * Build the inspector-backed sampler.
 *
 * @param open - Opens a connected inspector session / セッションを開く関数
 * @param wait - Waits for the profiled period / 計測期間を待つ関数
 * @returns The sampler / 標本取りの関数
 */
export function createInspectorSampler(
  open: () => InspectorSessionLike | Promise<InspectorSessionLike> = openInspectorSession,
  wait: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
): Sampler {
  return async (seconds) => {
    const session = await open();
    const post = session.post;
    try {
      await post('Profiler.enable');
      await post('Profiler.setSamplingInterval', { interval: SAMPLING_INTERVAL_MICROS });
      await post('Profiler.start');
      let stopped = false;
      try {
        await wait(seconds * 1000);
        const { profile } = (await post('Profiler.stop')) as { profile: InspectorProfile };
        stopped = true;
        return {
          samples: samplesFromInspectorProfile(profile, SAMPLING_INTERVAL_MICROS),
          intervalMicros: SAMPLING_INTERVAL_MICROS,
        };
      } finally {
        // Never leave the profiler running if the wait or stop threw.
        if (!stopped) await post('Profiler.stop').catch(() => undefined);
        // NOTE: Bun 1.3.13's JSC sampler thread keeps waking at the last
        // interval after stop/disable — measured ~5% of a core for the rest of
        // the process's life after one 1ms profile, vs 0.3% before. Restarting
        // at a 1s interval and stopping again parks it (back to 0.3%).
        await post('Profiler.setSamplingInterval', { interval: PARKED_INTERVAL_MICROS }).catch(
          () => undefined,
        );
        await post('Profiler.start').catch(() => undefined);
        await post('Profiler.stop').catch(() => undefined);
      }
    } finally {
      await post('Profiler.disable').catch(() => undefined);
      session.disconnect();
    }
  };
}

const defaultHeapStats = async (): Promise<JscHeapStats> => {
  const jsc = await import('bun:jsc');
  const s = jsc.heapStats();
  return { heapSize: s.heapSize, heapCapacity: s.heapCapacity, objectCount: s.objectCount };
};

const round1 = (n: number): number => Math.round(n * 10) / 10;

const GC_REASON =
  'Bun exposes no cumulative GC time to JS (bun:jsc heapStats has sizes and counts only), so GC time cannot be read directly.';
const GC_NOTE =
  'nonJsCpuMs = process CPU time - JS sampled time. It includes GC, native code (Prisma, I/O, JIT) and any JS the sampler missed; it is not GC alone. A negative value means the sample estimate exceeded the measured CPU.';

/**
 * Build a profiler with a single-run guard.
 *
 * @param deps - Collaborator overrides / 依存の差し替え
 * @returns `profile(seconds)` and `isRunning()` / プロファイル関数と実行中判定
 */
export function createCpuProfiler(deps: CpuProfilerDeps = {}) {
  const sampler = deps.sampler ?? createInspectorSampler();
  const cpuUsage = deps.cpuUsage ?? (() => process.cpuUsage());
  const now = deps.now ?? (() => performance.now());
  const heapStats = deps.heapStats ?? defaultHeapStats;
  const memoryUsage = deps.memoryUsage ?? (() => process.memoryUsage());
  const cpuCount = deps.cpuCount ?? (() => os.cpus().length);
  const pid = deps.pid ?? (() => process.pid);
  let running = false;

  /**
   * Profile this process for `seconds`.
   *
   * @param seconds - Already-validated duration / 検証済みの秒数
   * @returns The report / 結果
   * @throws {CpuProfileBusyError} When another profile is running / 実行中のとき
   */
  async function profile(seconds: number): Promise<CpuProfileReport> {
    // Set synchronously before the first await so two overlapping requests
    // cannot both pass the check.
    if (running) throw new CpuProfileBusyError();
    running = true;
    try {
      const startCpu = cpuUsage();
      const startAt = now();
      const raw = await sampler(seconds);
      // Read the end snapshot before summarizing so the aggregation's own CPU
      // is not counted as the profiled period's.
      const endCpu = cpuUsage();
      const wallMs = now() - startAt;
      const summary = summarizeSamples(raw.samples);
      const userMs = (endCpu.user - startCpu.user) / 1000;
      const systemMs = (endCpu.system - startCpu.system) / 1000;
      const cpuMs = userMs + systemMs;
      let jsc: JscHeapStats | null = null;
      try {
        jsc = await heapStats();
      } catch {
        jsc = null;
      }
      return {
        pid: pid(),
        seconds,
        wallMs: round1(wallMs),
        process: {
          cpuMs: round1(cpuMs),
          userMs: round1(userMs),
          systemMs: round1(systemMs),
          percentOfOneCore: round1(computeSelfCpuPercent(startCpu, endCpu, wallMs) ?? 0),
          cpuCount: cpuCount(),
        },
        js: {
          sampledMs: summary.sampledMs,
          sampleCount: summary.sampleCount,
          intervalMicros: raw.intervalMicros,
          percentOfProcessCpu: cpuMs > 0 ? round1((summary.sampledMs / cpuMs) * 100) : 0,
        },
        gc: {
          available: false,
          reason: GC_REASON,
          nonJsCpuMs: round1(cpuMs - summary.sampledMs),
          note: GC_NOTE,
        },
        heap: { jsc, process: memoryUsage() },
        topFunctions: summary.topFunctions,
        topStacks: summary.topStacks,
      };
    } finally {
      running = false;
    }
  }

  return { profile, isRunning: () => running };
}
