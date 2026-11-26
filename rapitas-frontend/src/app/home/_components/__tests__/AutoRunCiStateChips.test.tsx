/**
 * AutoRunCiStateChips.test
 *
 * Task 1554: the auto-run strip shows 「CI 待ち」 and 「CI 修正のため中断中」 with
 * the task id, distinct from each other and from the next-up task, and shows
 * nothing when no task is in either state.
 */
import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import type { ActiveTask } from '@/hooks/workflow/useThemeAutoRun';

vi.mock('next-intl', () => ({
  useTranslations: (namespace?: string) => (key: string) => `${namespace}.${key}`,
}));

vi.mock('lucide-react', async (importOriginal) => {
  const { buildLucideMock } = await import('@/__tests__/helpers/lucide-react-mock');
  return buildLucideMock(importOriginal);
});

const { AutoRunCiStateChips } = await import('../AutoRunCiStateChips');
const { AutoRunProgressStrip } = await import('../AutoRunProgressStrip');
const { AutoRunTaskSelect } = await import('../AutoRunTaskSelect');

const tasks: ActiveTask[] = [
  { id: 1531, title: 'B', role: 'head', ciState: 'preempted_for_ci_repair' },
  { id: 1532, title: 'C', role: 'companion' },
  { id: 1530, title: 'A', role: 'awaiting_ci', ciState: 'awaiting_ci' },
];

describe('AutoRunCiStateChips', () => {
  it('CI 待ちと中断中をタスク id 付きで別々のチップに出す', () => {
    render(<AutoRunCiStateChips tasks={tasks} />);
    const awaiting = screen.getByTestId('auto-run-ci-awaiting');
    const preempted = screen.getByTestId('auto-run-ci-preempted');
    expect(awaiting).toHaveTextContent('autoRun.progress.ciAwaiting');
    expect(awaiting).toHaveTextContent('#1530');
    expect(awaiting).not.toHaveTextContent('#1531');
    expect(preempted).toHaveTextContent('autoRun.progress.ciPreempted');
    expect(preempted).toHaveTextContent('#1531');
    expect(screen.queryByText('#1532')).not.toBeInTheDocument();
  });

  it('どちらの状態のタスクもなければ何も出さない', () => {
    const { container } = render(
      <AutoRunCiStateChips tasks={[{ id: 1, title: 'x', role: 'head' }]} />,
    );
    expect(container).toBeEmptyDOMElement();
    const empty = render(<AutoRunCiStateChips tasks={undefined} />);
    expect(empty.container).toBeEmptyDOMElement();
  });

  it('帯は先頭がいなくても CI 待ちのタスクを表示する', () => {
    render(
      <AutoRunProgressStrip
        status="running"
        currentTask={null}
        remainingCount={0}
        startedAt={null}
        activeTasks={[{ id: 1530, title: 'A', role: 'awaiting_ci', ciState: 'awaiting_ci' }]}
      />,
    );
    expect(screen.getByTestId('auto-run-ci-awaiting')).toHaveTextContent('#1530');
    expect(screen.getByText('autoRun.progress.choosingNext')).toBeInTheDocument();
  });

  it('プルダウンでも CI 待ち・中断中のタスクを状態付きで選べる', () => {
    render(<AutoRunTaskSelect tasks={tasks} selectedId={1531} onSelect={() => {}} />);
    const options = screen.getAllByRole('option').map((o) => o.textContent);
    expect(options).toEqual([
      '#1531 B (autoRun.progress.ciPreempted)',
      '#1532 C',
      '#1530 A (autoRun.progress.ciAwaiting)',
    ]);
  });
});
