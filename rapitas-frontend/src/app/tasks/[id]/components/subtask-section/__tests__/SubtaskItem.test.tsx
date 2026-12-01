/**
 * SubtaskItem.test
 *
 * Verifies the view-mode description panel: hidden by default, toggle
 * expands/collapses it, and no toggle renders without a description.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { SubtaskItem } from '../SubtaskItem';
import type { Task } from '@/types';

// next-intl mock echoes the key back so assertions can target the key path
// rather than a locale-specific string.
vi.mock('next-intl', () => ({
  useTranslations: () => (key: string) => key,
}));

// The store hook takes a selector; the live status is mutable per test.
let liveStatus: string | null = null;
vi.mock('@/stores/execution-state-store', () => ({
  useExecutionStateStore: (selector: (s: unknown) => unknown) =>
    selector({ getExecutingTaskStatus: () => liveStatus }),
}));

// Markdown pipeline is irrelevant here — render the description as-is.
vi.mock('@/feature/tasks/components/text/TaskDescription', () => ({
  default: ({ description }: { description: string }) => <div>{description}</div>,
}));

// NoteLinksSection pulls in the note store + portals; stub it and just assert
// it receives the subtask's id.
vi.mock('../../NoteLinksSection', () => ({
  default: ({ taskId }: { taskId: number }) => <div data-testid={`note-links-${taskId}`} />,
}));

const makeSubtask = (overrides: Partial<Task> = {}): Task => ({
  id: 1,
  title: 'Subtask 1',
  status: 'todo',
  priority: 'medium',
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
  ...overrides,
});

const baseProps = {
  isEditing: false,
  isSelectionMode: false,
  isSelected: false,
  isParallelExecutionRunning: false,
  executionStatus: undefined,
  editingSubtaskTitle: '',
  editingSubtaskDescription: '',
  editingSubtaskPriority: 'medium' as const,
  editingSubtaskEstimatedHours: '',
  editingSubtaskActualHours: '',
  onToggleSelection: vi.fn(),
  onStartEditing: vi.fn(),
  onSetEditingTitle: vi.fn(),
  onSetEditingDescription: vi.fn(),
  onSetEditingPriority: vi.fn(),
  onSetEditingEstimatedHours: vi.fn(),
  onSetEditingActualHours: vi.fn(),
  onSaveEdit: vi.fn(),
  onCancelEdit: vi.fn(),
  onUpdateStatus: vi.fn(),
};

describe('SubtaskItem details panel', () => {
  it('説明はデフォルトで非表示、トグルボタンだけ表示される', () => {
    render(
      <SubtaskItem {...baseProps} subtask={makeSubtask({ description: 'API仕様を確認する' })} />,
    );
    expect(screen.queryByText('API仕様を確認する')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'expand', expanded: false })).toBeInTheDocument();
  });

  it('トグルクリックで説明が展開/折りたたみされる', () => {
    render(
      <SubtaskItem {...baseProps} subtask={makeSubtask({ description: 'API仕様を確認する' })} />,
    );
    const toggle = screen.getByRole('button', { name: 'expand' });
    fireEvent.click(toggle);
    expect(screen.getByText('API仕様を確認する')).toBeInTheDocument();
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    fireEvent.click(toggle);
    expect(screen.queryByText('API仕様を確認する')).not.toBeInTheDocument();
  });

  it('説明が無い場合はトグルボタンを描画しない', () => {
    render(<SubtaskItem {...baseProps} subtask={makeSubtask()} />);
    expect(screen.queryByRole('button', { name: /expand|collapse/ })).not.toBeInTheDocument();
  });
});

describe('SubtaskItem status icon', () => {
  // Same rule as the task card: the done check matches the green line, not
  // the darker text green (user request, 2026-11-04).
  it('完了アイコンは縦線と同じ green-500 で描く', () => {
    render(<SubtaskItem {...baseProps} subtask={makeSubtask({ status: 'done' })} />);
    // NOTE: The status buttons carry the same label; the icon is the one that is not a button.
    const chip = screen
      .getAllByLabelText('statusDone')
      .find((el) => el.tagName !== 'BUTTON') as HTMLElement;
    expect(chip.className).toContain('text-green-500');
    expect(chip.className).not.toContain('text-green-700');
  });
});

describe('SubtaskItem running border', () => {
  afterEach(() => {
    liveStatus = null;
  });

  const draw = (overrides: Partial<Task> = {}) =>
    render(<SubtaskItem {...baseProps} subtask={makeSubtask(overrides)} />).container;

  it('実行中は枠線が回る', () => {
    liveStatus = 'running';
    expect(draw().querySelector('[data-border-spinner] rect')).toHaveAttribute('stroke', '#3b82f6');
  });

  it('実行していないときは枠線を描かない', () => {
    expect(draw().querySelector('[data-border-spinner]')).toBeNull();
  });

  it('完了サブタスクは実行情報が残っていても枠線を描かない', () => {
    liveStatus = 'running';
    expect(draw({ status: 'done' }).querySelector('[data-border-spinner]')).toBeNull();
  });
});
