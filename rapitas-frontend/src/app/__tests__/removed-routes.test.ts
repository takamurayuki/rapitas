/**
 * removed-routes.test
 *
 * The /demo/today-progress and /triage screens had no entry point and were removed.
 * Guards that neither the route directories nor references to their paths come back.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createElement } from 'react';
import { cleanup, fireEvent, render } from '@testing-library/react';
import { useMessages } from 'next-intl';
import { afterEach, describe, it, expect, vi } from 'vitest';
import KeyboardShortcuts from '@/components/common/KeyboardShortcuts';
import IntlProvider from '@/components/providers/IntlProvider';
import { useShortcutStore } from '@/stores/shortcut-store';

const push = vi.fn();
vi.mock('next/navigation', () => ({ useRouter: () => ({ push }) }));

const appDir = resolve(__dirname, '..');
const src = resolve(appDir, '..');
const REMOVED_DIRS = ['demo', 'triage'];
const REMOVED_PATHS = ['/triage', '/demo/today-progress'];

const listProductSources = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = resolve(dir, entry.name);
    if (entry.isDirectory()) return entry.name === '__tests__' ? [] : listProductSources(path);
    return /\.tsx?$/.test(entry.name) && !entry.name.includes('.test.') ? [path] : [];
  });

const sources = listProductSources(src);

describe('removed routes', () => {
  it('does not keep the removed route directories', () => {
    expect(REMOVED_DIRS.filter((name) => existsSync(resolve(appDir, name)))).toEqual([]);
  });

  it('has no removed route path in product source', () => {
    const offenders = sources.filter((file) => {
      const content = readFileSync(file, 'utf8');
      return REMOVED_PATHS.some((path) => content.includes(path));
    });
    expect(offenders).toEqual([]);
  });

  it('scans the product source, not an empty list', () => {
    expect(sources).toContain(resolve(src, 'stores/shortcut-store.ts'));
  });

  it('leaves test files out of the scan', () => {
    expect(sources).not.toContain(resolve(__filename));
  });
});

describe('entry points after the removal', () => {
  afterEach(cleanup);

  it('leaves bare triage keys alone while other shortcuts still fire', () => {
    render(createElement(IntlProvider, null, createElement(KeyboardShortcuts)));
    for (const key of ['a', 'h', 'r', 'n']) {
      // fireEvent returns false when the handler called preventDefault.
      expect(fireEvent.keyDown(window, { key })).toBe(true);
    }
    const binding = useShortcutStore.getState().shortcuts.find((s) => s.id === 'newTask')!;
    fireEvent.keyDown(window, {
      key: binding.key,
      ctrlKey: binding.ctrl,
      metaKey: binding.meta,
      shiftKey: binding.shift,
    });
    expect(push).toHaveBeenCalledWith('/tasks/new');
  });

  it('serves no triage messages through IntlProvider', () => {
    let served: Record<string, unknown> = {};
    const Probe = () => {
      served = useMessages() as Record<string, unknown>;
      return null;
    };
    render(createElement(IntlProvider, null, createElement(Probe)));
    expect(Object.keys(served)).toContain('nav');
    expect(Object.keys(served)).not.toContain('triage');
  });
});
