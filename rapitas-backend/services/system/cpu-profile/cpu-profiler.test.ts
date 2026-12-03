/**
 * cpu-profiler tests
 *
 * Uses a fake sampler and fake clocks so the busy flag, the failure path and
 * every field of the report are checked without starting a real profiler.
 */
import { describe, expect, test } from 'bun:test';
import { CpuProfileBusyError, createCpuProfiler, type CpuProfilerDeps } from './cpu-profiler';

function fakeDeps(over: Partial<CpuProfilerDeps> = {}): CpuProfilerDeps {
  const usages = [
    { user: 1_000_000, system: 0 },
    { user: 1_600_000, system: 400_000 },
  ];
  const times = [0, 10_000];
  return {
    sampler: async () => ({
      intervalMicros: 1000,
      samples: [
        { frames: [{ name: 'tick', location: 'a.ts:1' }], selfMs: 300 },
        { frames: [{ name: '(idle)', location: '' }], selfMs: 1 },
      ],
    }),
    cpuUsage: () => usages.shift() ?? { user: 0, system: 0 },
    now: () => times.shift() ?? 0,
    heapStats: async () => ({ heapSize: 10, heapCapacity: 20, objectCount: 3 }),
    memoryUsage: () => ({ rss: 1, heapTotal: 2, heapUsed: 3, external: 4, arrayBuffers: 5 }),
    cpuCount: () => 4,
    pid: () => 42,
    ...over,
  };
}

describe('createCpuProfiler', () => {
  test('reports process CPU, JS share, GC stand-in, heap and top functions', async () => {
    const report = await createCpuProfiler(fakeDeps()).profile(10);
    expect(report.pid).toBe(42);
    expect(report.seconds).toBe(10);
    expect(report.wallMs).toBe(10_000);
    expect(report.process).toEqual({
      cpuMs: 1000,
      userMs: 600,
      systemMs: 400,
      percentOfOneCore: 10,
      cpuCount: 4,
    });
    expect(report.js).toEqual({
      sampledMs: 300,
      sampleCount: 1,
      intervalMicros: 1000,
      percentOfProcessCpu: 30,
    });
    expect(report.gc.available).toBe(false);
    expect(report.gc.nonJsCpuMs).toBe(700);
    expect(report.gc.reason.length).toBeGreaterThan(10);
    expect(report.heap.jsc).toEqual({ heapSize: 10, heapCapacity: 20, objectCount: 3 });
    expect(report.heap.process.rss).toBe(1);
    expect(report.topFunctions[0]).toMatchObject({ name: 'tick', selfPercent: 100 });
    expect(report.topStacks).toHaveLength(1);
  });

  test('keeps a negative non-JS difference instead of clamping it', async () => {
    const deps = fakeDeps({
      sampler: async () => ({
        intervalMicros: 1000,
        samples: [{ frames: [{ name: 'x', location: '' }], selfMs: 5000 }],
      }),
    });
    const report = await createCpuProfiler(deps).profile(10);
    expect(report.gc.nonJsCpuMs).toBe(-4000);
  });

  test('rejects a second call while one is running', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const profiler = createCpuProfiler(
      fakeDeps({
        sampler: async () => {
          await gate;
          return { intervalMicros: 1000, samples: [] };
        },
      }),
    );
    const first = profiler.profile(1);
    expect(profiler.isRunning()).toBe(true);
    await expect(profiler.profile(1)).rejects.toBeInstanceOf(CpuProfileBusyError);
    release();
    await first;
    expect(profiler.isRunning()).toBe(false);
  });

  test('releases the busy flag after the sampler throws', async () => {
    let calls = 0;
    const profiler = createCpuProfiler(
      fakeDeps({
        sampler: async () => {
          calls += 1;
          if (calls === 1) throw new Error('inspector down');
          return { intervalMicros: 1000, samples: [] };
        },
      }),
    );
    await expect(profiler.profile(1)).rejects.toThrow('inspector down');
    expect(profiler.isRunning()).toBe(false);
    const report = await profiler.profile(1);
    expect(report.js.sampleCount).toBe(0);
    expect(report.js.percentOfProcessCpu).toBe(0);
  });

  test('reports a null heap when heap statistics are unavailable', async () => {
    const report = await createCpuProfiler(
      fakeDeps({
        heapStats: async () => {
          throw new Error('no jsc');
        },
      }),
    ).profile(1);
    expect(report.heap.jsc).toBeNull();
  });
});
