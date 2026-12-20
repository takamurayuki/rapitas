/**
 * CompactTaskDetailHeader.cancelled.test.tsx
 *
 * The detail header deliberately stays as it was for a cancelled task
 * (user decision, 2026-12-20): no "cancelled" wording is added there.
 */
import { describe, it, expect, vi } from 'vitest';
import { render } from '@testing-library/react';
import { NextIntlClientProvider, useTranslations } from 'next-intl';
import CompactTaskDetailHeader from '../CompactTaskDetailHeader';
import type { Task, Status } from '@/types';
import ja from '../../../../../../messages/ja.json';

function Header({ status }: { status: string }) {
  const t = useTranslations('task');
  const task: Task = {
    id: 2132,
    title: 'Sample',
    status: status as Status,
    priority: 'medium',
    createdAt: '2024-01-01T00:00:00Z',
    updatedAt: '2024-01-01T00:00:00Z',
  };
  return (
    <CompactTaskDetailHeader
      task={task}
      t={t}
      onStatusUpdate={vi.fn()}
      saveField={vi.fn()}
      toggleProtected={vi.fn()}
    />
  );
}

const headerHtml = (status: string) => {
  const { container, unmount } = render(
    <NextIntlClientProvider locale="ja" messages={ja}>
      <Header status={status} />
    </NextIntlClientProvider>,
  );
  const html = container.innerHTML;
  unmount();
  return html;
};

describe('CompactTaskDetailHeader — cancelled', () => {
  it('cancelled の見出しは直す前と同じ', () => {
    // An unmapped status renders exactly what 'cancelled' rendered before this change.
    const html = headerHtml('cancelled');
    expect(html).toBe(headerHtml('unmapped-status'));
    // Covers visible text as well as title / aria-label.
    expect(html).not.toContain('取り消し');
  });
});
