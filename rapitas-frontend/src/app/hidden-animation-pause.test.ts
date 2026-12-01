/**
 * hidden-animation-pause.test
 *
 * While a window is minimised, in the tray or fully covered, the decorative
 * loops (ラピ's avatar and the running-task border) must be paused by the
 * global `[data-app-hidden]` rule and nothing may override it. jsdom does not
 * resolve the cascade, so this holds the structure that makes the rule win.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { resolve, join, extname } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render } from '@testing-library/react';

vi.mock('next-intl', () => ({
  useTranslations: () => (key: string) => `rapiAvatar.${key}`,
}));
const { mockUseAppVisibility } = vi.hoisted(() => ({ mockUseAppVisibility: vi.fn() }));
vi.mock('@/hooks/common/useAppVisibility', () => ({
  useAppVisibility: mockUseAppVisibility,
}));

import { RapiAvatar } from '@/components/rapi-avatar/avatar/RapiAvatar';
import BorderSpinner from '@/components/ui/spinner/BorderSpinner';
import AppVisibilityBridge from '@/components/common/AppVisibilityBridge';

/**
 * globals.css plus every stylesheet it @imports from ../styles/globals/, in @import order.
 * An unresolvable import throws, so a missing part cannot turn the test green on empty text.
 */
function readGlobalsCss(): string {
  const entry = readFileSync(resolve(__dirname, './globals.css'), 'utf8');
  const parts = [...entry.matchAll(/@import\s+['"](\.\.\/styles\/globals\/[^'"]+)['"]/g)].map((m) =>
    readFileSync(resolve(__dirname, m[1]), 'utf8'),
  );
  if (parts.length === 0) throw new Error('globals.css imports no ../styles/globals parts');
  return [entry, ...parts].join('\n');
}

const globalsCss = readGlobalsCss();

/** Production source files under a directory, tests excluded. */
function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) return name === 'node_modules' ? [] : sourceFiles(full);
    const isSource = ['.ts', '.tsx', '.css'].includes(extname(name));
    return isSource && !/\.test\.|__tests__/.test(full) ? [full] : [];
  });
}

describe('hidden window pauses decorative animation', () => {
  afterEach(() => {
    document.documentElement.removeAttribute('data-app-hidden');
    mockUseAppVisibility.mockReset();
  });

  it('globals.css pauses every element and pseudo-element with !important', () => {
    const rule =
      /\[data-app-hidden='true'\] \*,\s*\[data-app-hidden='true'\] \*::before,\s*\[data-app-hidden='true'\] \*::after\s*\{[^}]*animation-play-state:\s*paused\s*!important/;
    expect(globalsCss).toMatch(rule);
  });

  it('the avatar stylesheet has no rule that wins over the pause', () => {
    const { container } = render(createElement(RapiAvatar, { state: 'idle' }));
    const sheet = Array.from(container.querySelectorAll('style'))
      .map((s) => s.textContent ?? '')
      .join('\n');
    expect(sheet).not.toMatch(/animation-play-state\s*:\s*running/);
    expect(sheet).not.toContain('data-app-hidden');
  });

  it('the running-task border sets no animation-play-state of its own', () => {
    const html = renderToStaticMarkup(createElement(BorderSpinner, { shape: 32, color: 'red' }));
    expect(html).toContain('icon-outer-border-spin');
    expect(html).not.toContain('animation-play-state');
  });

  it('no production source keeps animation-play-state: running', () => {
    const offenders = sourceFiles(resolve(__dirname, '..')).filter((f) =>
      /animation-play-state\s*:\s*running/.test(readFileSync(f, 'utf8')),
    );
    expect(offenders).toEqual([]);
  });

  it('sets the attribute when hidden and removes it when shown again', () => {
    mockUseAppVisibility.mockReturnValue(true);
    const { rerender } = render(createElement(AppVisibilityBridge));
    expect(document.documentElement.getAttribute('data-app-hidden')).toBe('true');

    mockUseAppVisibility.mockReturnValue(false);
    rerender(createElement(AppVisibilityBridge));
    expect(document.documentElement.hasAttribute('data-app-hidden')).toBe(false);
  });
});
