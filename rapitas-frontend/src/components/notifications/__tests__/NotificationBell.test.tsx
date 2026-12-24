/**
 * NotificationBell.test
 *
 * The weekly review carries one line per study kind, so the bell shows all of
 * it; every other notice stays cut at two lines. Rendered through the header
 * toolbar, which is where the bell is drawn in the app.
 */
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';

const notice = (id: number, type: string, message: string) => ({
  id,
  type,
  title: `title${id}`,
  message,
  link: null,
  isRead: true,
  metadata: null,
  createdAt: new Date().toISOString(),
});

vi.mock('next-intl', () => ({ useTranslations: () => (key: string) => key }));
vi.mock('next/navigation', () => ({
  usePathname: () => '/dashboard',
  useRouter: () => ({ push: vi.fn() }),
}));
vi.mock('@/feature/tasks/pomodoro/GlobalPomodoroWidget', () => ({ default: () => null }));
vi.mock('@/components/LanguageSwitcher', () => ({ default: () => null }));
vi.mock('@/feature/developer-mode/hooks/useNotifications', () => ({
  useNotifications: () => ({
    notifications: [
      notice(1, 'goal_weekly_review', '要約\n科目A: 直近70点\n科目B: 直近50点'),
      notice(2, 'task_reminder', '1行目\n2行目\n3行目'),
    ],
    unreadCount: 0,
    isLoading: false,
    fetchNotifications: vi.fn(),
    markAsRead: vi.fn(),
    markAllAsRead: vi.fn(),
    deleteNotification: vi.fn(),
    deleteAllNotifications: vi.fn(),
  }),
}));
vi.mock('@/components/goal-reflection', () => ({
  GoalReflectionModal: () => null,
  openGoalReflection: vi.fn(),
}));

import { HeaderToolbar } from '@/components/header/header-toolbar';

const toolbarProps = {
  isMoreMenuOpen: false,
  setIsMoreMenuOpen: vi.fn(),
  moreMenuRef: { current: null },
  isDarkMode: false,
  darkModeMounted: true,
  toggleTheme: vi.fn(),
  isTauriEnv: false,
  isRestarting: false,
  handleRestartClick: vi.fn(),
};

const openBell = () => {
  render(<HeaderToolbar {...toolbarProps} />);
  fireEvent.click(screen.getByRole('button', { name: 'title' }));
};
const body = (start: string) =>
  screen.getByText((_, el) => el?.tagName === 'P' && !!el.textContent?.startsWith(start));

describe('NotificationBell message lines', () => {
  it('keeps every line of the weekly review', () => {
    openBell();
    expect(body('要約')).toHaveClass('whitespace-pre-line');
    expect(body('要約')).not.toHaveClass('line-clamp-2');
  });

  it('clamps other notifications to two lines', () => {
    openBell();
    expect(body('1行目')).toHaveClass('line-clamp-2');
    expect(body('1行目')).not.toHaveClass('whitespace-pre-line');
  });
});
