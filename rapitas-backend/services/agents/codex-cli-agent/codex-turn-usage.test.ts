/**
 * codex-turn-usage.test
 *
 * Unit tests for addTurnUsage using the recorded `turn.completed` line shape.
 */
import { describe, test, expect } from 'bun:test';
import { addTurnUsage } from './codex-turn-usage';

const RECORDED = { input_tokens: 1000, cached_input_tokens: 400, output_tokens: 50 };

describe('addTurnUsage', () => {
  test('converts one turn to the Claude-style definition', () => {
    expect(addTurnUsage(undefined, RECORDED)).toEqual({ input: 600, cacheRead: 400, output: 50 });
  });

  test('sums two turns', () => {
    const first = addTurnUsage(undefined, RECORDED);
    const second = addTurnUsage(first, {
      input_tokens: 200,
      cached_input_tokens: 100,
      output_tokens: 7,
    });
    expect(second).toEqual({ input: 700, cacheRead: 500, output: 57 });
  });

  test('clamps cached above input and treats missing cached as 0', () => {
    expect(
      addTurnUsage(undefined, { input_tokens: 10, cached_input_tokens: 99, output_tokens: 1 }),
    ).toEqual({ input: 0, cacheRead: 10, output: 1 });
    expect(addTurnUsage(undefined, { input_tokens: 10, output_tokens: 1 })).toEqual({
      input: 10,
      cacheRead: 0,
      output: 1,
    });
  });

  test('negative, NaN, string and Infinity fields count as 0', () => {
    expect(
      addTurnUsage(undefined, {
        input_tokens: -5,
        cached_input_tokens: Number.NaN,
        output_tokens: '12',
      }),
    ).toEqual({ input: 0, cacheRead: 0, output: 0 });
    expect(addTurnUsage(undefined, { input_tokens: Infinity })).toEqual({
      input: 0,
      cacheRead: 0,
      output: 0,
    });
  });

  test.each([undefined, null, 'x', 5, [1, 2]])(
    'non-object usage %p leaves totals unchanged',
    (bad) => {
      const prev = { input: 1, cacheRead: 2, output: 3 };
      expect(addTurnUsage(prev, bad)).toBe(prev);
      expect(addTurnUsage(undefined, bad)).toBeUndefined();
    },
  );
});
