/**
 * inspector-sampler
 *
 * The real sampler behind GET /cpu-profile: profiles this process through
 * `node:inspector` and turns the result into normalized samples. Not
 * responsible for CPU time, heap figures or the single-run guard — see
 * cpu-profiler.ts.
 *
 * NOTE: Uses `node:inspector`'s Profiler.start/stop. Measured on Bun 1.3.13
 * (2026-12-03): it returns nodes with call frames plus sample ids, and stop()
 * really stops. `bun:jsc`'s startSamplingProfiler was rejected because it has
 * no stop, so the cost would outlive the request.
 */
import type { ProfileSample } from './profile-summary';

/** Sampling interval requested from the profiler. */
export const SAMPLING_INTERVAL_MICROS = 1000;

/** What a sampler returns: normalized samples and the interval they were taken at. */
export interface SamplerResult {
  samples: ProfileSample[];
  intervalMicros: number;
}

/** Profiles this process for `seconds` and returns the samples. */
export type Sampler = (seconds: number) => Promise<SamplerResult>;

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
