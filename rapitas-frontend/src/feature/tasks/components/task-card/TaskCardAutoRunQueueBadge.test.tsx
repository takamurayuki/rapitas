import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import TaskCardAutoRunQueueBadge from './TaskCardAutoRunQueueBadge';
import type { Task } from '@/types';
import ja from '../../../../../messages/fragments/ja/36-autoRun.json';

// 保留の文言だけは日本語 fragment から引き、画面に出る文そのものを確かめる。
vi.mock('next-intl', () => ({
  useTranslations: () => (key: string, values?: Record<string, string | number>) => {
    const [group, name] = key.split('.');
    if (group !== 'ciRepairHold') return key;
    const text = (ja.autoRun.ciRepairHold as Record<string, string>)[name];
    return text.replace(/\{(\w+)\}/g, (_, v: string) => String(values?.[v]));
  },
}));

const createMockTask = (overrides: Partial<Task> = {}): Task =>
  ({
    id: 1,
    title: 'Task',
    status: 'todo',
    priority: 'medium',
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
    ...overrides,
  }) as Task;

describe('TaskCardAutoRunQueueBadge', () => {
  it('エージェント実行中は何も表示しない（既存の実行中バッジとの重複防止）', () => {
    const { container } = render(
      <TaskCardAutoRunQueueBadge
        task={createMockTask({ autoRunCurrent: true })}
        isExecuting={true}
      />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it('autoRunCurrent=true かつ非実行中 → 「次に着手」バッジを表示する', () => {
    render(
      <TaskCardAutoRunQueueBadge
        task={createMockTask({ autoRunCurrent: true, autoRunQueued: false })}
        isExecuting={false}
      />,
    );
    expect(screen.getByText('taskCard.autoRunNextUp')).toBeInTheDocument();
  });

  it('autoRunQueued=true かつ非実行中 → 「順番待ち」バッジを表示する', () => {
    render(
      <TaskCardAutoRunQueueBadge
        task={createMockTask({ autoRunCurrent: false, autoRunQueued: true })}
        isExecuting={false}
      />,
    );
    expect(screen.getByText('taskCard.autoRunQueued')).toBeInTheDocument();
  });

  // 2026-11-25: the current pick showed 次に着手 for 30〜65 min while another
  // task held the only slot, and looked stuck. It is waiting its turn.
  it('選択済みでも他タスクが枠を埋めている → 「順番待ち」と枠待ちの説明を表示する', () => {
    render(
      <TaskCardAutoRunQueueBadge
        task={createMockTask({ autoRunCurrent: true, autoRunWaitingForSlot: true })}
        isExecuting={false}
      />,
    );
    expect(screen.getByText('taskCard.autoRunQueued')).toBeInTheDocument();
    expect(screen.queryByText('taskCard.autoRunNextUp')).toBeNull();
    expect(
      screen.getByText('taskCard.autoRunQueued').closest('[title]')?.getAttribute('title'),
    ).toBe('taskCard.autoRunWaitingForSlotTooltip');
  });

  it('どちらのフラグも false → 何も表示しない', () => {
    const { container } = render(
      <TaskCardAutoRunQueueBadge
        task={createMockTask({ autoRunCurrent: false, autoRunQueued: false })}
        isExecuting={false}
      />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it('両フラグとも未設定(undefined) → 何も表示しない', () => {
    const { container } = render(
      <TaskCardAutoRunQueueBadge task={createMockTask()} isExecuting={false} />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  // task 1570: a task waiting for CI is neither next up nor queued.
  it('CI 待ちは「次に着手」より優先して「CI 待ち」を表示する', () => {
    render(
      <TaskCardAutoRunQueueBadge
        task={createMockTask({
          autoRunAwaitingCi: true,
          autoRunCurrent: true,
          autoRunQueued: true,
        })}
        isExecuting={false}
      />,
    );
    expect(screen.getByText('awaitingCi.card')).toBeInTheDocument();
    expect(screen.getByTitle('awaitingCi.cardTooltip')).toBeInTheDocument();
    expect(screen.queryByText('taskCard.autoRunNextUp')).toBeNull();
    expect(screen.queryByText('taskCard.autoRunQueued')).toBeNull();
  });

  it('CI 待ちでもエージェント実行中は何も表示しない', () => {
    const { container } = render(
      <TaskCardAutoRunQueueBadge
        task={createMockTask({ autoRunAwaitingCi: true })}
        isExecuting={true}
      />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it('autoRunCurrent が autoRunQueued より優先される', () => {
    render(
      <TaskCardAutoRunQueueBadge
        task={createMockTask({ autoRunCurrent: true, autoRunQueued: true })}
        isExecuting={false}
      />,
    );
    expect(screen.getByText('taskCard.autoRunNextUp')).toBeInTheDocument();
    expect(screen.queryByText('taskCard.autoRunQueued')).not.toBeInTheDocument();
  });

  // task 1619: CI の修正の割り込みで保留中のタスク。
  it('保留中は「CIの修正の割り込みで保留中」と対象タスクを、他の状態より優先して表示する', () => {
    render(
      <TaskCardAutoRunQueueBadge
        task={createMockTask({
          autoRunCiRepairHold: { repairTaskId: 1554 },
          autoRunAwaitingCi: true,
          autoRunCurrent: true,
          autoRunQueued: true,
        })}
        isExecuting={false}
      />,
    );
    const badge = screen.getByText(/CIの修正の割り込みで保留中/);
    expect(badge).toHaveTextContent('#1554');
    expect(badge.closest('[title]')?.getAttribute('title')).toBe(
      ja.autoRun.ciRepairHold.cardTooltip,
    );
    expect(screen.queryByText('taskCard.autoRunNextUp')).toBeNull();
    expect(screen.queryByText('awaitingCi.card')).toBeNull();
  });

  it('再開後のデータ(null)で再描画すると保留の表示が消える', () => {
    const { container, rerender } = render(
      <TaskCardAutoRunQueueBadge
        task={createMockTask({ autoRunCiRepairHold: { repairTaskId: 1554 } })}
        isExecuting={false}
      />,
    );
    expect(screen.getByText(/CIの修正の割り込みで保留中/)).toBeInTheDocument();

    rerender(
      <TaskCardAutoRunQueueBadge
        task={createMockTask({ autoRunCiRepairHold: null })}
        isExecuting={false}
      />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it('待ち先が分からない保留は番号なしで表示する', () => {
    render(
      <TaskCardAutoRunQueueBadge
        task={createMockTask({ autoRunCiRepairHold: { repairTaskId: null } })}
        isExecuting={false}
      />,
    );
    expect(screen.getByText(ja.autoRun.ciRepairHold.card)).toBeInTheDocument();
    expect(screen.queryByText(/#/)).toBeNull();
  });

  it('保留中でもエージェント実行中は何も表示しない', () => {
    const { container } = render(
      <TaskCardAutoRunQueueBadge
        task={createMockTask({ autoRunCiRepairHold: { repairTaskId: 1554 } })}
        isExecuting={true}
      />,
    );
    expect(container).toBeEmptyDOMElement();
  });
});
