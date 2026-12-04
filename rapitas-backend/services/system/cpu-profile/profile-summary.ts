/**
 * profile-summary
 *
 * Turns normalized CPU-profile samples into the per-function and per-stack
 * shares the operator reads. Pure: it knows nothing about which profiler
 * produced the samples, so it is tested without one.
 */

/** One frame of a sampled stack. */
export interface ProfileFrame {
  /** Function name; empty for anonymous functions. */
  name: string;
  /** `file:line`, or empty for native frames. */
  location: string;
}

/** One sample: the stack from outermost to innermost, and the time it stands for. */
export interface ProfileSample {
  frames: ProfileFrame[];
  selfMs: number;
}

/** A function's share of the JS samples. */
export interface FunctionShare {
  name: string;
  location: string;
  selfMs: number;
  selfPercent: number;
  totalPercent: number;
}

/** One distinct stack and its share of the JS samples. */
export interface StackShare {
  frames: string[];
  percent: number;
  ms: number;
}

/** Result of {@link summarizeSamples}. */
export interface ProfileSummary {
  sampleCount: number;
  idleSampleCount: number;
  sampledMs: number;
  topFunctions: FunctionShare[];
  topStacks: StackShare[];
}

/** Leaf names that mean "no JS was running" — counting them would inflate JS time. */
const IDLE_LEAVES = new Set(['(idle)', '(program)']);

const round1 = (n: number): number => Math.round(n * 10) / 10;

const frameKey = (fr: ProfileFrame): string => `${fr.name || '(anonymous)'} (${fr.location})`;

/**
 * Aggregate samples into the hottest functions and stacks.
 *
 * @param samples - Normalized samples / 正規化した標本
 * @param limits - How many functions and stacks to keep / 返す件数の上限
 * @returns Shares in percent of the non-idle samples / 非 idle 標本に対する割合
 */
export function summarizeSamples(
  samples: readonly ProfileSample[],
  limits: { topFunctions?: number; topStacks?: number } = {},
): ProfileSummary {
  const maxFunctions = limits.topFunctions ?? 30;
  const maxStacks = limits.topStacks ?? 15;
  const fns = new Map<string, { name: string; location: string; self: number; total: number }>();
  const stacks = new Map<string, { frames: string[]; ms: number }>();
  let sampleCount = 0;
  let idleSampleCount = 0;
  let sampledMs = 0;

  for (const sample of samples) {
    const leaf = sample.frames[sample.frames.length - 1];
    if (!leaf || IDLE_LEAVES.has(leaf.name)) {
      idleSampleCount += 1;
      continue;
    }
    sampleCount += 1;
    sampledMs += sample.selfMs;
    // A recursive function appears several times in one stack but must add the
    // sample to its total only once, or totals would exceed 100%.
    const seen = new Set<string>();
    for (const fr of sample.frames) {
      const key = frameKey(fr);
      const entry = fns.get(key) ?? {
        name: fr.name || '(anonymous)',
        location: fr.location,
        self: 0,
        total: 0,
      };
      if (!seen.has(key)) {
        entry.total += sample.selfMs;
        seen.add(key);
      }
      fns.set(key, entry);
    }
    fns.get(frameKey(leaf))!.self += sample.selfMs;
    const frames = sample.frames.map(frameKey);
    const stackKey = frames.join('\n');
    const stack = stacks.get(stackKey) ?? { frames, ms: 0 };
    stack.ms += sample.selfMs;
    stacks.set(stackKey, stack);
  }

  const pct = (ms: number): number => (sampledMs > 0 ? round1((ms / sampledMs) * 100) : 0);
  const topFunctions = [...fns.values()]
    .filter((e) => e.self > 0 || e.total > 0)
    .sort((a, b) => b.self - a.self || b.total - a.total || a.name.localeCompare(b.name))
    .slice(0, maxFunctions)
    .map((e) => ({
      name: e.name,
      location: e.location,
      selfMs: round1(e.self),
      selfPercent: pct(e.self),
      totalPercent: pct(e.total),
    }));
  const topStacks = [...stacks.values()]
    .sort((a, b) => b.ms - a.ms || a.frames.join().localeCompare(b.frames.join()))
    .slice(0, maxStacks)
    .map((s) => ({ frames: s.frames, percent: pct(s.ms), ms: round1(s.ms) }));

  return { sampleCount, idleSampleCount, sampledMs: round1(sampledMs), topFunctions, topStacks };
}
