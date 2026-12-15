/**
 * ci-repair-stale-cause-entries.test
 *
 * Task 1877: the reason a stale CI repair reservation was handed to a person has
 * to be readable on both screens — the task card's status chip and the detail
 * page's hook. Real messages and the real translator, so a missing key or a
 * disconnected entry fails here; only the network is replaced.
 */
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, renderHook, waitFor } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import type { Task } from '@/types';
import { useBlockedCauseLabel } from '@/app/tasks/[id]/hooks/useBlockedCauseLabel';
import { TaskCardStatusIcon } from '@/feature/tasks/components/task-card/card-parts/TaskCardStatusIcon';
import type { TaskCardHook } from '@/feature/tasks/components/task-card/useTaskCard';
import messages from '../../../../messages/ja.json';

const CASES = [
  [
    'ci_repair_stale_pr_merged',
    'PRはマージ済みのため、CI修正の予約を取り消しました。結果を確認してください。',
  ],
  [
    'ci_repair_stale_head_changed',
    '待っている間にPRの先頭が変わり検査が通ったため、CI修正の予約を取り消しました。未検証の変更を確認してください。',
  ],
  [
    'ci_repair_stale_unconfirmed',
    'PRの状態を60分確認できないため、CI修正の予約を取り消しました。PRを確認してください。',
  ],
] as const;

const wrapper = ({ children }: { children: ReactNode }) => (
  <NextIntlClientProvider locale="ja" messages={messages}>
    {children}
  </NextIntlClientProvider>
);

const status = { label: 'blocked', color: '', bgColor: '', borderColor: 'border-l-red-500' };
const tc = {
  executionStatus: null,
  isWaitingForInput: false,
  currentStatus: status,
  waitingAmberConfig: status,
} as unknown as TaskCardHook;

afterEach(() => {
  vi.unstubAllGlobals();
});

describe.each(CASES)('%s', (cause, text) => {
  it('is the title of the task card status chip', () => {
    const task = { id: 1, title: 'T', status: 'blocked', blockedCause: cause } as unknown as Task;
    const { container } = render(<TaskCardStatusIcon task={task} tc={tc} />, { wrapper });

    expect(container.firstElementChild?.getAttribute('title')).toBe(text);
  });

  it('reaches the detail page from the transition history', async () => {
    // The order the backend writes: the repair round opens, then the handover.
    const transitions = [{ cause: 'ci_repair' }, { cause }];
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ success: true, transitions }),
      }),
    );

    const { result } = renderHook(() => useBlockedCauseLabel(7, true), { wrapper });

    await waitFor(() => expect(result.current).toBe(text));
  });
});
