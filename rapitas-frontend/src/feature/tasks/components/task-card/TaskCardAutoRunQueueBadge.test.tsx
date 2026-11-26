import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import TaskCardAutoRunQueueBadge from './TaskCardAutoRunQueueBadge';
import type { Task } from '@/types';

vi.mock('next-intl', () => ({
  useTranslations: () => (key: string) => key,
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

  // Task 1554: CI wait and CI-repair preemption are distinct from 次に着手.
  it('CI 待ちのタスク → 「CI 待ち」を表示し、「次に着手」は出さない', () => {
    render(
      <TaskCardAutoRunQueueBadge
        task={createMockTask({ status: 'in-progress', autoRunAwaitingCi: true })}
        isExecuting={false}
      />,
    );
    expect(screen.getByTestId('auto-run-badge-awaiting-ci')).toHaveTextContent(
      'taskCard.autoRunAwaitingCi',
    );
    expect(screen.queryByText('taskCard.autoRunNextUp')).not.toBeInTheDocument();
  });

  it('CI 修正のため中断中 → 先頭でも「次に着手」ではなく中断中を表示する', () => {
    render(
      <TaskCardAutoRunQueueBadge
        task={createMockTask({ autoRunCurrent: true, autoRunPreemptedForCiRepair: true })}
        isExecuting={false}
      />,
    );
    expect(screen.getByTestId('auto-run-badge-preempted-ci-repair')).toHaveTextContent(
      'taskCard.autoRunPreemptedForCiRepair',
    );
    expect(screen.queryByText('taskCard.autoRunNextUp')).not.toBeInTheDocument();
  });

  it('区切りを待っている間（エージェント実行中）も中断予定を表示する', () => {
    render(
      <TaskCardAutoRunQueueBadge
        task={createMockTask({ autoRunCurrent: true, autoRunPreemptedForCiRepair: true })}
        isExecuting={true}
      />,
    );
    expect(screen.getByTestId('auto-run-badge-preempted-ci-repair')).toBeInTheDocument();
  });

  it('3 つの状態は data-testid で区別される', () => {
    const { rerender } = render(
      <TaskCardAutoRunQueueBadge
        task={createMockTask({ autoRunCurrent: true })}
        isExecuting={false}
      />,
    );
    expect(screen.getByTestId('auto-run-badge-next-up')).toBeInTheDocument();
    expect(screen.queryByTestId('auto-run-badge-awaiting-ci')).not.toBeInTheDocument();
    rerender(
      <TaskCardAutoRunQueueBadge
        task={createMockTask({ autoRunAwaitingCi: true })}
        isExecuting={false}
      />,
    );
    expect(screen.queryByTestId('auto-run-badge-next-up')).not.toBeInTheDocument();
    expect(screen.getByTestId('auto-run-badge-awaiting-ci')).toBeInTheDocument();
  });
});
