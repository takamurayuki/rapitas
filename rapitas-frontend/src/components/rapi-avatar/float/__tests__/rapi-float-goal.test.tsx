/**
 * rapi-float-goal.test (task 2255)
 *
 * The open goal reaches ラピ wherever she is drawn: from this document's own
 * address in the browser, and on the desktop from the main window's root
 * layout, across the event bus, into her window's note request.
 *
 * NOTE: the desktop case renders the real root layout. Only the chrome around
 * her is stubbed; `MainWindowOnly`, `RapiAvatarHost`, the bridge and her
 * page are real, so removing or gating any of them fails here.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, renderHook, screen, fireEvent, cleanup } from '@testing-library/react';

const emitted: Array<{ target: string; event: string; payload: unknown }> = [];
const listeners = new Map<string, (payload: unknown) => void>();
vi.mock('../tauri-bus', () => ({
  invokeQuietly: () => {},
  sendToWindow: (target: string, event: string, payload?: unknown) => {
    emitted.push({ target, event, payload });
  },
  onTauriEvent: (event: string, handler: (payload: unknown) => void, onReady?: () => void) => {
    listeners.set(event, handler);
    onReady?.();
    return () => listeners.delete(event);
  },
}));
let pathname = '/goals/detail';
let search = 'id=7';
vi.mock('next/navigation', () => ({
  usePathname: () => pathname,
  useSearchParams: () => new URLSearchParams(search),
  useRouter: () => ({ push: () => {} }),
}));
vi.mock('next-intl', () => ({
  useTranslations: (ns: string) => (key: string) => `${ns}.${key}`,
}));
vi.mock('@/app/pomodoro-float/_hooks/use-stale-document-reload', () => ({
  useStaleDocumentReload: () => {},
}));
vi.mock('../../panel/spaces', () => {
  const spaces = {
    spaces: [],
    currentId: null,
    currentTitle: null,
    problem: null,
    save: () => {},
    restore: async () => null,
    refresh: async () => {},
    open: async () => null,
    startNew: () => {},
  };
  return { useRapiSpaces: () => spaces, RapiSpaceSwitcher: () => null };
});

// The layout's chrome: providers pass their children through, the rest is empty.
const through = vi.hoisted(
  () =>
    ({ children }: { children?: unknown }) =>
      children as never,
);
const nothing = vi.hoisted(() => () => null);
vi.mock('geist/font/sans', () => ({ GeistSans: { variable: '' } }));
vi.mock('geist/font/mono', () => ({ GeistMono: { variable: '' } }));
vi.mock('@/app/globals.css', () => ({}));
vi.mock('@/components/providers/IntlProvider', () => ({ default: through }));
vi.mock('@/contexts/AuthContext', () => ({ AuthProvider: through }));
vi.mock('@/feature/tasks/pomodoro/PomodoroProvider', () => ({ PomodoroProvider: through }));
vi.mock('@/components/ui/toast/ToastContainer', () => ({ ToastProvider: through }));
vi.mock('@/components/ui/dialog/ConfirmDialogProvider', () => ({ ConfirmDialogProvider: through }));
vi.mock('@/components/voice', () => ({ VoiceInputProvider: through }));
vi.mock('@/components/providers/ExternalLinksProvider', () => ({ default: through }));
vi.mock('@/components/common/AppContent', () => ({ default: through }));
vi.mock('@/components/common/KeyboardShortcuts', () => ({ default: nothing }));
vi.mock('@/components/providers/ScheduleReminderProvider', () => ({ default: nothing }));
vi.mock('@/components/providers/UsageBudgetPromptProvider', () => ({ default: nothing }));
vi.mock('@/components/notifications/notification-toaster', () => ({
  NotificationToaster: nothing,
}));
vi.mock('@/components/common/TaskNavigateListener', () => ({ TaskNavigateListener: nothing }));
vi.mock('@/components/link-view/LinkViewHost', () => ({ default: nothing }));
vi.mock('@/components/providers/ApiCredentialsInitializer', () => ({ default: nothing }));
vi.mock('@/components/common/CacheWarmupInitializer', () => ({ default: nothing }));
vi.mock('@/components/common/AppVisibilityBridge', () => ({ default: nothing }));
vi.mock('@/components/smart-command-bar/SmartCommandBar', () => ({ default: nothing }));
vi.mock('@/feature/terminal', () => ({ TerminalProvider: nothing }));
vi.mock('@/components/common/conditional-header', () => ({ default: nothing }));
vi.mock('@/components/common/DesktopTitleBar', () => ({ default: nothing }));
vi.mock('@/components/common/OfflineIndicatorLoader', () => ({ default: nothing }));
vi.mock('@/components/common/UpdateBanner', () => ({ default: nothing }));
vi.mock('@/components/common/GlobalErrorReporter', () => ({ default: nothing }));
vi.mock('@/components/common/SetupGate', () => ({ default: nothing }));
vi.mock('@/feature/settings/SettingsModal', () => ({ SettingsModal: nothing }));

import RootLayout from '@/app/layout';
import { RapiAvatarPanel } from '../../panel/RapiAvatarPanel';
import { RapiFloatPage } from '../RapiFloatPage';
import { useRapiLocation } from '../rapi-environment';
import { goalIdFromLocation } from '../rapi-float-protocol';

let drafts: Array<Record<string, unknown>> = [];

beforeEach(() => {
  emitted.length = 0;
  listeners.clear();
  drafts = [];
  pathname = '/goals/detail';
  search = 'id=7';
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    const answer = (value: unknown) =>
      ({ ok: true, status: 200, json: async () => value }) as Response;
    if (String(url).includes('/assistant/route')) return answer({ routed: true, intent: 'note' });
    if (String(url).includes('/assistant/note/draft')) {
      drafts.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return new Promise<Response>(() => {});
    }
    return answer({});
  });
});
afterEach(() => {
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  vi.unstubAllGlobals();
});

/** The main window on the desktop: what its root layout sends to her window. */
async function sentByTheMainWindow(): Promise<{ goalId?: number } | undefined> {
  (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
  // NOTE: the layout draws <html>, which only mounts on the document itself.
  render(
    <RootLayout>
      <main />
    </RootLayout>,
    { container: document },
  );
  await act(async () => {});
  const sent = emitted.filter((e) => e.event === 'rapi-float://location').at(-1);
  cleanup();
  if (sent) expect(sent.target).toBe('rapi-float');
  return sent?.payload as { goalId?: number } | undefined;
}

/** Her window: its own address has no goal, only what the main window sent. */
async function askInHerWindow(location: unknown): Promise<Record<string, unknown>> {
  pathname = '/rapi-float';
  search = '';
  render(
    <RapiFloatPage>
      <RapiAvatarPanel
        open
        onClose={() => {}}
        dark={false}
        placement={{
          side: 'above',
          right: 24,
          bottom: 100,
          width: 448,
          tailOffsetPx: 34,
          maxHeightPx: 600,
        }}
      />
    </RapiFloatPage>,
  );
  await act(async () => listeners.get('rapi-float://location')?.(location));
  const box = screen.getByRole('textbox');
  fireEvent.change(box, { target: { value: 'ノートにまとめて' } });
  await act(async () => {
    fireEvent.keyDown(box, { key: 'Enter' });
  });
  await vi.waitFor(() => expect(drafts).toHaveLength(1), { timeout: 10_000 });
  return drafts[0];
}

describe('the open goal on the desktop', { timeout: 20_000 }, () => {
  it('passes the goal id to her window', async () => {
    const location = await sentByTheMainWindow();
    expect(location?.goalId).toBe(7);
    expect((await askInHerWindow(location)).goalId).toBe(7);
  });

  it('is left out on other screens', async () => {
    pathname = '/tasks';
    const location = await sentByTheMainWindow();
    expect(location).toBeDefined();
    expect(location && 'goalId' in location).toBe(false);
    expect('goalId' in (await askInHerWindow(location))).toBe(false);
  });
});

describe('the open goal in the browser', () => {
  it('reads this document', () => {
    expect(renderHook(() => useRapiLocation()).result.current.goalId).toBe(7);
  });

  it('accepts only a positive integer on the goal screen', () => {
    expect(goalIdFromLocation('/goals/detail/', '12')).toBe(12);
    for (const id of [null, '', '0', '-1', 'abc', '1e3', '1.5', '99999999999999999999']) {
      expect(goalIdFromLocation('/goals/detail', id)).toBeUndefined();
    }
    expect(goalIdFromLocation('/goals', '12')).toBeUndefined();
    expect(goalIdFromLocation(null, '12')).toBeUndefined();
  });
});
