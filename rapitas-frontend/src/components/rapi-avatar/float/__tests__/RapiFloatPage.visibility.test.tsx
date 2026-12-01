/**
 * RapiFloatPage.visibility.test
 *
 * ラピ's window is a document of its own, so it needs the app-hidden flag of
 * its own: `data-app-hidden` follows what the desktop says about `rapi-float`,
 * not about the main window.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render } from '@testing-library/react';

const native = vi.hoisted(() => ({ invoke: vi.fn(), listen: vi.fn() }));
vi.mock('@tauri-apps/api/event', () => ({ listen: native.listen, emitTo: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: native.invoke }));
vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => ({ label: 'rapi-float' }),
}));
// The location bus is not under test: the main window never speaks here.
vi.mock('../tauri-bus', () => ({
  invokeQuietly: () => {},
  sendToWindow: () => {},
  onTauriEvent: () => () => {},
}));
vi.mock('@/app/pomodoro-float/_hooks/use-stale-document-reload', () => ({
  useStaleDocumentReload: () => {},
}));

import { RapiFloatPage } from '../RapiFloatPage';
import { setAppHidden } from '@/hooks/common/app-visibility-store';

const hiddenAttr = () => document.documentElement.getAttribute('data-app-hidden');

const flush = () =>
  act(async () => {
    await vi.dynamicImportSettled();
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
  });

async function mount() {
  const view = render(
    <RapiFloatPage>
      <span>her</span>
    </RapiFloatPage>,
  );
  await flush();
  return view;
}

/** What the desktop sends on `app://visibility`. */
function send(label: string, hidden: boolean) {
  const call = native.listen.mock.calls.find(([event]) => event === 'app://visibility');
  expect(call).toBeDefined();
  act(() => call![1]({ payload: { label, hidden } }));
}

describe("ラピ's window visibility", () => {
  beforeEach(() => {
    Object.defineProperty(window, '__TAURI_INTERNALS__', { value: {}, configurable: true });
    native.listen.mockReset().mockResolvedValue(vi.fn());
    native.invoke.mockReset().mockResolvedValue({ label: 'rapi-float', hidden: false });
    setAppHidden(false);
  });
  afterEach(() => {
    Reflect.deleteProperty(window, '__TAURI_INTERNALS__');
    setAppHidden(false);
    document.documentElement.removeAttribute('data-app-hidden');
  });

  it('marks the document hidden and clears it again, before any location arrives', async () => {
    const view = await mount();
    expect(view.queryByText('her')).toBeNull();
    expect(hiddenAttr()).toBeNull();

    send('rapi-float', true);
    expect(hiddenAttr()).toBe('true');

    send('rapi-float', false);
    expect(hiddenAttr()).toBeNull();
  });

  it("ignores the main window's state", async () => {
    await mount();
    send('main', true);
    expect(hiddenAttr()).toBeNull();
  });

  it('picks up a hidden state it was never told about by asking', async () => {
    native.invoke.mockResolvedValue({ label: 'rapi-float', hidden: true });
    await mount();
    expect(native.invoke).toHaveBeenCalledWith('get_window_visibility');
    expect(hiddenAttr()).toBe('true');
  });
});
