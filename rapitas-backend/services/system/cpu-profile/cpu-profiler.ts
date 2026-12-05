/**
 * cpu-profiler
 *
 * Takes one CPU profile of this backend process for a bounded number of
 * seconds and reports where the JS time went, next to the whole process's CPU
 * time and heap size. Not responsible for deciding who may call it — the route
 * does that — nor for talking to the inspector (inspector-sampler.ts).
 */
import os from 'node:os';
import { computeSelfCpuPercent } from '../cpu-usage-monitor';
import { createInspectorSampler, type Sampler } from './inspector-sampler';
import { summarizeSamples, type FunctionShare, type StackShare } from './profile-summary';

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
