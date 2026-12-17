/**
 * screen-mock-frame-answer.test
 *
 * Pins the eight conditions under which the page believes the frame's answer: one passing
 * answer, and one answer per condition that breaks exactly that condition.
 */
import { describe, expect, it } from 'vitest';
import { readFrameAnswer } from './screen-mock-frame-answer';

const OWN = {} as Window;
const el = (over: Record<string, unknown> = {}) => ({
  path: [0, 2],
  tag: 'div',
  text: 'hello',
  outer: '<div>hello</div>',
  ...over,
});
const answer = (over: Record<string, unknown> = {}) => ({
  type: 'rapitas-mock-answer',
  id: 7,
  rect: { x: 1, y: 2, w: 30, h: 40 },
  doc: { w: 800, h: 600 },
  partial: false,
  more: 0,
  elements: [el()],
  ...over,
});
const read = (data: unknown, source: unknown = OWN, id = 7) =>
  readFrameAnswer({ source, data }, OWN, id);

describe('readFrameAnswer', () => {
  it('believes a well-formed answer from its own frame', () => {
    const got = read(answer());
    expect(got?.elements).toHaveLength(1);
    expect(got?.rect).toEqual({ x: 1, y: 2, w: 30, h: 40 });
  });

  it('drops fields it does not know', () => {
    const got = read(answer({ extra: 1, elements: [el({ evil: '<img>' })] }));
    expect(got).not.toHaveProperty('extra');
    expect(got?.elements[0]).not.toHaveProperty('evil');
  });

  it.each([
    ['source: another window', () => read(answer(), {} as Window)],
    ['source: none', () => read(answer(), null)],
    ['id: not the one waited on', () => read(answer({ id: 8 }))],
    ['type: another message', () => read(answer({ type: 'x' }))],
    ['number: negative', () => read(answer({ rect: { x: -1, y: 0, w: 1, h: 1 } }))],
    ['number: not finite', () => read(answer({ doc: { w: Infinity, h: 5 } }))],
    ['number: text', () => read(answer({ rect: { x: '1', y: 0, w: 1, h: 1 } }))],
    ['more: fractional', () => read(answer({ more: 1.5 }))],
    ['partial: not a boolean', () => read(answer({ partial: 'no' }))],
    ['elements: none', () => read(answer({ elements: [] }))],
    ['elements: eleven', () => read(answer({ elements: Array.from({ length: 11 }, () => el()) }))],
    ['path: negative', () => read(answer({ elements: [el({ path: [-1] })] }))],
    ['path: fractional', () => read(answer({ elements: [el({ path: [1.5] })] }))],
    ['path: 41 long', () => read(answer({ elements: [el({ path: new Array(41).fill(0) })] }))],
    ['tag: upper case', () => read(answer({ elements: [el({ tag: 'DIV' })] }))],
    ['tag: 13 chars', () => read(answer({ elements: [el({ tag: 'a'.repeat(13) })] }))],
    ['text: 121 chars', () => read(answer({ elements: [el({ text: 'a'.repeat(121) })] }))],
    ['outer: 401 chars', () => read(answer({ elements: [el({ outer: 'a'.repeat(401) })] }))],
    ['data: a string', () => read('rapitas-mock-answer')],
  ])('refuses %s', (_name, run) => {
    expect(run()).toBeNull();
  });

  it('accepts the limits exactly', () => {
    const got = read(
      answer({
        elements: Array.from({ length: 10 }, () =>
          el({
            path: new Array(40).fill(0),
            tag: 'a'.repeat(12),
            text: 'a'.repeat(120),
            outer: 'a'.repeat(400),
          }),
        ),
      }),
    );
    expect(got?.elements).toHaveLength(10);
  });
});
