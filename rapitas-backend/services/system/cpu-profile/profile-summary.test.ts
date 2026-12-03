/**
 * profile-summary tests
 *
 * Pins how normalized samples become the per-function and per-stack shares the
 * operator reads: idle exclusion, recursion counted once, ties and empty input.
 */
import { describe, expect, test } from 'bun:test';
import { summarizeSamples, type ProfileSample } from './profile-summary';

const f = (name: string, location = 'a.ts:1') => ({ name, location });

describe('summarizeSamples', () => {
  test('returns self and total shares and the hottest stacks', () => {
    const samples: ProfileSample[] = [
      { frames: [f('tick'), f('hash')], selfMs: 3 },
      { frames: [f('tick'), f('hash')], selfMs: 3 },
      { frames: [f('tick')], selfMs: 2 },
      { frames: [f('other')], selfMs: 2 },
    ];
    const s = summarizeSamples(samples);
    expect(s.sampleCount).toBe(4);
    expect(s.sampledMs).toBe(10);
    const hash = s.topFunctions.find((x) => x.name === 'hash');
    const tick = s.topFunctions.find((x) => x.name === 'tick');
    expect(hash?.selfPercent).toBe(60);
    expect(hash?.totalPercent).toBe(60);
    expect(tick?.selfPercent).toBe(20);
    expect(tick?.totalPercent).toBe(80);
    expect(s.topFunctions[0].name).toBe('hash');
    expect(s.topStacks[0]).toEqual({
      frames: ['tick (a.ts:1)', 'hash (a.ts:1)'],
      percent: 60,
      ms: 6,
    });
  });

  test('empty input yields zeros without dividing by zero', () => {
    const s = summarizeSamples([]);
    expect(s).toEqual({
      sampleCount: 0,
      idleSampleCount: 0,
      sampledMs: 0,
      topFunctions: [],
      topStacks: [],
    });
  });

  test('excludes (idle) and (program) leaves from JS time', () => {
    const s = summarizeSamples([
      { frames: [f('(idle)', '')], selfMs: 5 },
      { frames: [f('(program)', '')], selfMs: 5 },
      { frames: [f('work')], selfMs: 1 },
    ]);
    expect(s.sampleCount).toBe(1);
    expect(s.idleSampleCount).toBe(2);
    expect(s.sampledMs).toBe(1);
    expect(s.topFunctions.map((x) => x.name)).toEqual(['work']);
  });

  test('names anonymous functions and counts recursion once in total', () => {
    const s = summarizeSamples([{ frames: [f(''), f('rec'), f('rec'), f('rec')], selfMs: 4 }]);
    const rec = s.topFunctions.find((x) => x.name === 'rec');
    expect(rec?.totalPercent).toBe(100);
    expect(rec?.selfPercent).toBe(100);
    expect(s.topFunctions.some((x) => x.name === '(anonymous)')).toBe(true);
  });

  test('caps the number of functions and stacks', () => {
    const samples = Array.from({ length: 50 }, (_, i) => ({ frames: [f(`fn${i}`)], selfMs: 1 }));
    const s = summarizeSamples(samples, { topFunctions: 30, topStacks: 15 });
    expect(s.topFunctions).toHaveLength(30);
    expect(s.topStacks).toHaveLength(15);
  });

  test('breaks equal shares by name so the order is stable', () => {
    const s = summarizeSamples([
      { frames: [f('b')], selfMs: 1 },
      { frames: [f('a')], selfMs: 1 },
    ]);
    expect(s.topFunctions.map((x) => x.name)).toEqual(['a', 'b']);
  });
});
