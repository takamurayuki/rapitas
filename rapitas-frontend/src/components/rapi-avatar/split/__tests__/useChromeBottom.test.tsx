/**
 * useChromeBottom.test
 *
 * On the desktop ラピ is drawn in a window with no header to measure, so the
 * split pane must start where the main window says its header ends — the
 * CSS fallback there was 4rem and covered the bottom 33px of the header.
 */
import { describe, it, expect } from 'vitest';
import { renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { RapiEnvironmentProvider } from '../../float/rapi-environment';
import { splitTop, useChromeBottomPx } from '../useChromeBottom';

const inHerWindow = (chromeBottomPx?: number) =>
  function Wrapper({ children }: { children: ReactNode }) {
    return (
      <RapiEnvironmentProvider
        value={{ pathname: '/', panelParam: null, dark: false, floating: true, chromeBottomPx }}
      >
        {children}
      </RapiEnvironmentProvider>
    );
  };

describe('where the split pane starts', () => {
  it('uses the main window’s measurement in her own window', () => {
    const { result } = renderHook(() => useChromeBottomPx(), { wrapper: inHerWindow(97) });
    expect(result.current).toBe(97);
    expect(splitTop(result.current)).toBe('97px');
  });

  it('falls back to the CSS variable when the main window sent nothing', () => {
    const { result } = renderHook(() => useChromeBottomPx(), { wrapper: inHerWindow(undefined) });
    expect(result.current).toBeNull();
    expect(splitTop(result.current)).toBe('var(--app-chrome-bottom, 4rem)');
  });
});
