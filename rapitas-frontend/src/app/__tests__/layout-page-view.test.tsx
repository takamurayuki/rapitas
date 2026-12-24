/**
 * layout-page-view.test
 *
 * The real root layout records screen opens. Only the other chrome is stubbed;
 * `MainWindowOnly` and `PageViewRecorder` are real, so unwiring the recorder
 * fails here.
 */
import { StrictMode } from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, cleanup } from '@testing-library/react';

let pathname = '/kanban';
vi.mock('next/navigation', () => ({
  usePathname: () => pathname,
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push: () => {} }),
}));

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
vi.mock('@/components/rapi-avatar/RapiAvatarHost', () => ({ default: nothing }));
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

const fetchMock = vi.fn(async () => new Response('{}'));

/** The bodies of the page view requests sent so far. */
const postedPaths = () =>
  (fetchMock.mock.calls as unknown as [string, RequestInit][])
    .filter(([url]) => String(url).endsWith('/behavior/page-view'))
    .map(([, init]) => (JSON.parse(String(init.body)) as { path: string }).path);

// NOTE: the layout draws <html>, which only mounts on the document itself.
const layout = () => (
  <StrictMode>
    <RootLayout>
      <main />
    </RootLayout>
  </StrictMode>
);

beforeEach(() => {
  fetchMock.mockClear();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('root layout page views', () => {
  it('posts a page view from the root layout', async () => {
    pathname = '/kanban';
    const view = render(layout(), { container: document });
    await act(async () => {});
    expect(postedPaths()).toEqual(['/kanban']);

    pathname = '/tasks/123';
    view.rerender(layout());
    await act(async () => {});
    expect(postedPaths()).toEqual(['/kanban', '/tasks/[id]']);
  });

  it('posts nothing from the today-todo popup', async () => {
    pathname = '/today-todo';
    render(layout(), { container: document });
    await act(async () => {});
    expect(postedPaths()).toEqual([]);
  });
});
