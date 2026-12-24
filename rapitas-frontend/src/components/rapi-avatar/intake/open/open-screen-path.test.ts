/**
 * open-screen-path.test (task 2294)
 *
 * Only the listed shapes may move a window, and each kind only to its own path.
 */
import { describe, it, expect } from 'vitest';
import { openableTarget, type OpenTarget } from './open-screen-path';

const ideas: OpenTarget = { screen: 'ideas', path: '/ideas' };

describe('openableTarget', () => {
  it.each(['calendar', 'knowledge', 'concerns', 'ideas'] as const)(
    '番号なしの画面を通す (%s)',
    (screen) => {
      const target: OpenTarget = { screen, path: `/${screen}` };
      expect(openableTarget(target)).toBe(target);
    },
  );

  it('外部の道筋は通さない', () => {
    expect(openableTarget(ideas)).toBe(ideas);
    expect(openableTarget({ screen: 'ideas', path: '//evil.example' })).toBeNull();
  });

  it('種類と道筋が違えば通さない', () => {
    const calendar: OpenTarget = { screen: 'calendar', path: '/calendar' };
    expect(openableTarget(calendar)).toBe(calendar);
    expect(openableTarget({ screen: 'calendar', path: '/knowledge' })).toBeNull();
  });

  it('完全一致でない道筋は通さない', () => {
    expect(openableTarget(ideas)).toBe(ideas);
    for (const path of ['/Ideas', '/ideas/', '/ideas?id=1', ' /ideas', '/ideas\n', '']) {
      expect(openableTarget({ screen: 'ideas', path })).toBeNull();
    }
  });

  it.each([
    { screen: 'goal', path: '/goals/detail?id=3' },
    { screen: 'task', path: '/tasks/2262?showHeader=true' },
    { screen: 'notes', path: '/notes' },
    { screen: 'goals', path: '/goals' },
  ] as const)('今の4種類は通す (%o)', (target) => {
    expect(openableTarget(target)).toBe(target);
  });

  it('行き先が無ければ null', () => {
    expect(openableTarget(null)).toBeNull();
    expect(openableTarget(undefined)).toBeNull();
  });
});
