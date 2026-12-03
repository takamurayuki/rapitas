/**
 * cpu-profiler tests
 *
 * Uses a fake sampler and fake clocks so the busy flag, the failure path and
 * every field of the report are checked without starting a real profiler.
 */
import { describe, expect, test } from 'bun:test';
import {
  CpuProfileBusyError,
  createCpuProfiler,
  createInspectorSampler,
  samplesFromInspectorProfile,
  type CpuProfilerDeps,
  type InspectorProfile,
} from './cpu-profiler';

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

describe('samplesFromInspectorProfile', () => {
  test('rebuilds each stack from the root and drops the root frame', () => {
    const profile: InspectorProfile = {
      nodes: [
        { id: 1, callFrame: { functionName: '(root)', url: '', lineNumber: -1 }, children: [2] },
        {
          id: 2,
          callFrame: {
            functionName: 'tick',
            url: 'file:///C:/x/rapitas-backend/services/a.ts',
            lineNumber: 9,
          },
          children: [3],
        },
        { id: 3, callFrame: { functionName: 'now', url: '', lineNumber: -1 } },
      ],
      samples: [3, 2, 99],
    };
    const samples = samplesFromInspectorProfile(profile, 1000);
    expect(samples).toEqual([
      {
        frames: [
          { name: 'tick', location: 'services/a.ts:10' },
          { name: 'now', location: '' },
        ],
        selfMs: 1,
      },
      { frames: [{ name: 'tick', location: 'services/a.ts:10' }], selfMs: 1 },
    ]);
  });

  test('returns no samples for an empty profile', () => {
    expect(samplesFromInspectorProfile({ nodes: [], samples: [] }, 1000)).toEqual([]);
  });
});

describe('createInspectorSampler', () => {
  function fakeSession(failOn?: string) {
    const calls: Array<[string, object]> = [];
    let disconnected = false;
    const profile: InspectorProfile = {
      nodes: [
        { id: 1, callFrame: { functionName: '(root)', url: '', lineNumber: -1 }, children: [2] },
        { id: 2, callFrame: { functionName: 'tick', url: '', lineNumber: -1 } },
      ],
      samples: [2, 2],
    };
    return {
      calls,
      isDisconnected: () => disconnected,
      open: () => ({
        post: async (method: string, params: object = {}) => {
          calls.push([method, params]);
          if (method === failOn) throw new Error(`${method} failed`);
          return method === 'Profiler.stop' ? { profile } : {};
        },
        disconnect: () => {
          disconnected = true;
        },
      }),
    };
  }

  test('parks the sampler thread at a slow interval after stopping', async () => {
    // Measured on Bun 1.3.13: after Profiler.stop/disable the JSC sampler
    // thread keeps waking at the last interval, leaving ~5% of a core in use
    // for the life of the process. A start/stop at 1s parks it (0.3%).
    const s = fakeSession();
    const result = await createInspectorSampler(s.open, async () => {})(1);
    expect(result.samples).toHaveLength(2);
    expect(s.calls.map(([m, p]) => `${m}${JSON.stringify(p)}`)).toEqual([
      'Profiler.enable{}',
      'Profiler.setSamplingInterval{"interval":1000}',
      'Profiler.start{}',
      'Profiler.stop{}',
      'Profiler.setSamplingInterval{"interval":1000000}',
      'Profiler.start{}',
      'Profiler.stop{}',
      'Profiler.disable{}',
    ]);
    expect(s.isDisconnected()).toBe(true);
  });

  test('still stops, parks and disconnects when the wait throws', async () => {
    const s = fakeSession();
    const sampler = createInspectorSampler(s.open, async () => {
      throw new Error('aborted');
    });
    await expect(sampler(1)).rejects.toThrow('aborted');
    const methods = s.calls.map(([m]) => m);
    expect(methods.slice(-4)).toEqual([
      'Profiler.setSamplingInterval',
      'Profiler.start',
      'Profiler.stop',
      'Profiler.disable',
    ]);
    expect(methods.filter((m) => m === 'Profiler.stop').length).toBe(2);
    expect(s.isDisconnected()).toBe(true);
  });

  test('disconnects when enabling the profiler fails', async () => {
    const s = fakeSession('Profiler.enable');
    await expect(createInspectorSampler(s.open, async () => {})(1)).rejects.toThrow(
      'Profiler.enable failed',
    );
    expect(s.isDisconnected()).toBe(true);
  });
});
