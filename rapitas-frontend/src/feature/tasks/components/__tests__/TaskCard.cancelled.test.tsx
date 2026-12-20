/**
 * TaskCard.cancelled.test.tsx
 *
 * A cancelled task's card must read as cancelled and not as "todo". StatusConfig
 * and the translations are the real ones: TaskCard.test.tsx replaces both, so it
 * could not see a missing definition.
 */
import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import TaskCard from '../TaskCard';
import type { Task, Status } from '@/types';
import ja from '../../../../../messages/ja.json';
import en from '../../../../../messages/en.json';

vi.mock('@/components/ui/toast/ToastContainer', () => ({
  useToast: () => ({ showToast: vi.fn() }),
}));
vi.mock('@/components/ui/dialog/ConfirmDialogProvider', () => ({
  useConfirmDialog: () => vi.fn().mockResolvedValue(false),
}));
vi.mock('@/stores/execution-state-store', () => ({
  useExecutionStateStore: (selector: (state: unknown) => unknown) =>
    selector({
      getExecutingTaskStatus: () => null,
      getExecutingTaskStartedAt: () => null,
      getExecutingTaskActiveMs: () => 0,
      executingTasks: new Map(),
    }),
}));
vi.mock('@/lib/logger', () => ({
  createLogger: () => ({ info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }),
}));
vi.mock('@/lib/api-client', () => ({ prefetch: vi.fn() }));
vi.mock('@/utils/api', () => ({ API_BASE_URL: 'http://localhost:3001' }));

const renderCard = (
  status: string,
  {
    locale = 'ja',
    isSelectionMode = false,
  }: { locale?: 'ja' | 'en'; isSelectionMode?: boolean } = {},
) => {
  const task: Task = {
    id: 2132,
    title: 'Sample',
    status: status as Status,
    priority: 'medium',
    createdAt: '2024-01-01T00:00:00Z',
    updatedAt: '2024-01-01T00:00:00Z',
  };
  return render(
    <NextIntlClientProvider locale={locale} messages={locale === 'ja' ? ja : en}>
      <TaskCard
        task={task}
        isSelectionMode={isSelectionMode}
        onTaskClick={vi.fn()}
        onStatusChange={vi.fn()}
        onToggleSelect={vi.fn()}
      />
    </NextIntlClientProvider>,
  );
};

/** The card's left line classes and its status glyph. */
const cardLook = (status: string) => {
  const { container, unmount } = renderCard(status);
  const card = container.querySelector('[data-task-card]')!;
  const look = {
    classes: card.className,
    line: card.className.split(/\s+/).filter((c) => c.includes('border-l-')),
    icon: card.querySelector('div.w-7.h-7 > svg')!.innerHTML,
  };
  unmount();
  return look;
};

describe('TaskCard — cancelled', () => {
  it('cancelled のカードに「取り消し」が見える文字で出る', () => {
    renderCard('cancelled');
    const tag = screen.getByText('取り消し');
    expect(tag.closest('.sr-only, .hidden, [hidden], [aria-hidden="true"]')).toBeNull();
  });

  it('cancelled のアイコンと左の線は todo と違う', () => {
    const cancelled = cardLook('cancelled');
    const todo = cardLook('todo');
    expect(cancelled.icon).not.toBe(todo.icon);
    expect(cancelled.line).not.toEqual(todo.line);
    expect(cancelled.line).toContain('border-l-zinc-600');
    expect(cancelled.classes).toContain('border-l-4');
    expect(cancelled.classes).not.toMatch(/border-(dashed|dotted)/);
  });

  it('英語の表示では Cancelled になる', () => {
    renderCard('cancelled', { locale: 'en' });
    expect(screen.getByText('Cancelled')).toBeInTheDocument();
  });

  it('選択モードでも札が残る', () => {
    renderCard('cancelled', { isSelectionMode: true });
    expect(screen.getByRole('checkbox')).toBeInTheDocument();
    expect(screen.getByText('取り消し')).toBeInTheDocument();
  });

  it.each(['todo', 'in-progress', 'done', 'blocked'])(
    'cancelled 以外の状態では札が出ない (%s)',
    (status) => {
      renderCard(status);
      expect(screen.queryByText('取り消し')).not.toBeInTheDocument();
    },
  );
});
