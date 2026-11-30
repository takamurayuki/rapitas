/**
 * useChromeBottom.test
 *
 * On the desktop ラピ is drawn in a window with no header to measure, so the
 * split pane must start where the main window says its header ends — the
 * CSS fallback there was 4rem and covered the bottom 33px of the header.
 */
import { describe, it, expect, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { RapiEnvironmentProvider } from '../../float/rapi-environment';
import { splitTop, useChromeBottomPx, useMeasuredChromeBottom } from '../useChromeBottom';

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

  // 2026-11-30: measured once at mount, before the desktop caption was laid
  // above the header, the main window sent 65 while the header ended at 97.
  it('measures again after mount, so a caption added later is counted', () => {
    vi.useFakeTimers();
    const header = document.createElement('header');
    header.className = 'app-main-header';
    let bottom = 65;
    header.getBoundingClientRect = () => ({ bottom }) as DOMRect;
    document.body.appendChild(header);
    try {
      const { result } = renderHook(() => useMeasuredChromeBottom(true));
      expect(result.current).toBe(65);
      bottom = 97; // the caption now sits above the header
      act(() => {
        vi.advanceTimersByTime(1000);
      });
      expect(result.current).toBe(97);
    } finally {
      header.remove();
      vi.useRealTimers();
    }
  });
});
