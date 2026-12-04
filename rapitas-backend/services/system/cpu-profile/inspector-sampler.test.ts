/**
 * inspector-sampler tests
 *
 * Rebuilding stacks from an inspector profile, and the start/stop/park
 * sequence the real sampler sends, using a fake inspector session.
 */
import { describe, expect, test } from 'bun:test';
import {
  createInspectorSampler,
  samplesFromInspectorProfile,
  type InspectorProfile,
} from './inspector-sampler';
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
