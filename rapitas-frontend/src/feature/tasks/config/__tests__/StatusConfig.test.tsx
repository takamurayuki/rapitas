/**
 * StatusConfig.test.tsx
 *
 * ステータス設定解決（todoフォールバック含む）、in-progress判定、
 * ラベル翻訳、アイコン描画の分岐を検証する。
 */
import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import TaskCardSubtaskPanel from '../../components/task-card/TaskCardSubtaskPanel';
import { SubtaskItem } from '@/app/tasks/[id]/components/subtask-section/SubtaskItem';
import type { Task } from '@/types';
import ja from '../../../../../messages/ja.json';
import {
  statusConfig,
  isInProgressStatus,
  resolveStatusConfig,
  getStatusDisplay,
  renderStatusIcon,
  statusIconColor,
} from '../StatusConfig';

vi.mock('@/stores/execution-state-store', () => ({
  useExecutionStateStore: (selector: (state: unknown) => unknown) =>
    selector({ executingTasks: new Map(), getExecutingTaskStatus: () => null }),
}));
vi.mock('@/components/ui/toast/ToastContainer', () => ({
  useToast: () => ({ showToast: vi.fn() }),
}));

// The done check sat as green-700 beside a green-500 left line, which read as
// a duller green once cards stopped being tinted by status (#1288). The icon
// matches the line; text keeps green-700, which green-500 is too light for.
describe('statusIconColor', () => {
  it('draws the done icon in the same green as the card line', () => {
    const lineAsText = statusConfig.done.borderColor.replace(/border-l-/g, 'text-');
    expect(statusIconColor(statusConfig.done)).toBe(lineAsText);
  });

  it('keeps the darker green for done text', () => {
    expect(statusConfig.done.color).toBe('text-green-700 dark:text-green-300');
  });

  it('falls back to the text colour for statuses without an icon colour', () => {
    expect(statusIconColor(statusConfig.todo)).toBe(statusConfig.todo.color);
  });
});

describe('isInProgressStatus', () => {
  it('in-progressをtrueと判定すること', () => {
    expect(isInProgressStatus('in-progress')).toBe(true);
  });

  it('blockedもin-progress扱いすること（UX仕様）', () => {
    expect(isInProgressStatus('blocked')).toBe(true);
  });

  it('todo/doneはfalseを返すこと', () => {
    expect(isInProgressStatus('todo')).toBe(false);
    expect(isInProgressStatus('done')).toBe(false);
  });

  it('null/undefinedはfalseを返すこと', () => {
    expect(isInProgressStatus(null)).toBe(false);
    expect(isInProgressStatus(undefined)).toBe(false);
  });
});

describe('resolveStatusConfig', () => {
  it('既知のstatusはそのまま返すこと', () => {
    expect(resolveStatusConfig('done')).toBe(statusConfig.done);
    expect(resolveStatusConfig('in-progress')).toBe(statusConfig['in-progress']);
  });

  it('blockedはin-progressと同じ見た目（statusInProgressラベル）を持つこと', () => {
    expect(resolveStatusConfig('blocked').labelKey).toBe('statusInProgress');
  });

  it('未知のstatusはtodoにフォールバックすること', () => {
    expect(resolveStatusConfig('unknown-status')).toBe(statusConfig.todo);
  });

  it('null/undefinedはtodoにフォールバックすること', () => {
    expect(resolveStatusConfig(null)).toBe(statusConfig.todo);
    expect(resolveStatusConfig(undefined)).toBe(statusConfig.todo);
  });
});

describe('getStatusDisplay', () => {
  const t = (key: string) => `translated:${key}`;

  it('labelKeyを翻訳した文字列をlabelとして含むこと', () => {
    const display = getStatusDisplay(t, 'done');
    expect(display.label).toBe('translated:statusDone');
    expect(display.color).toBe(statusConfig.done.color);
  });

  it('未知のstatusでもtodo設定+翻訳ラベルを返すこと', () => {
    const display = getStatusDisplay(t, 'nonexistent');
    expect(display.label).toBe('translated:statusTodo');
  });
});

describe('renderStatusIcon', () => {
  it('todoは塗りつぶし無しの矩形のみを描画すること', () => {
    const { container } = render(<>{renderStatusIcon('todo')}</>);
    const rects = container.querySelectorAll('rect');
    expect(rects).toHaveLength(1);
    expect(rects[0].getAttribute('fill')).toBe('none');
  });

  it('in-progressは枠+塗りつぶし矩形の2要素を描画すること', () => {
    const { container } = render(<>{renderStatusIcon('in-progress')}</>);
    const rects = container.querySelectorAll('rect');
    expect(rects).toHaveLength(2);
    expect(rects[1].getAttribute('fill')).toBe('currentColor');
  });

  it('blockedはin-progressと同じ描画になること', () => {
    const { container } = render(<>{renderStatusIcon('blocked')}</>);
    expect(container.querySelectorAll('rect')).toHaveLength(2);
  });

  it('doneはチェックマークのpathを描画すること', () => {
    const { container } = render(<>{renderStatusIcon('done')}</>);
    const path = container.querySelector('path');
    expect(path).not.toBeNull();
    expect(path?.getAttribute('d')).toContain('M5 13l4 4L19 7');
  });

  it('未知のstatusはtodoと同じフォールバック描画になること', () => {
    const { container } = render(<>{renderStatusIcon('unknown')}</>);
    const rects = container.querySelectorAll('rect');
    expect(rects).toHaveLength(1);
    expect(container.querySelector('path')).toBeNull();
  });
});

/** Flattens a rendered status icon to [tag, attributes] pairs, so its shape is pinned literally. */
const iconShape = (status: string) => {
  const { container, unmount } = render(<>{renderStatusIcon(status)}</>);
  const shape = Array.from(container.querySelectorAll('*')).map((el) => [
    el.tagName,
    Object.fromEntries(Array.from(el.attributes).map((a) => [a.name, a.value])),
  ]);
  unmount();
  return shape;
};

const RECT = {
  x: '3',
  y: '10',
  width: '18',
  height: '4',
  rx: '2',
  stroke: 'currentColor',
  'stroke-width': '2',
  fill: 'none',
};
const SVG = { class: 'w-4 h-4', fill: 'none', viewBox: '0 0 24 24' };
const TODO_ICON = [
  ['svg', SVG],
  ['rect', RECT],
];
const IN_PROGRESS_ICON = [
  ['svg', SVG],
  ['rect', RECT],
  ['rect', { x: '3', y: '10', width: '10', height: '4', rx: '2', fill: 'currentColor' }],
];
const IN_PROGRESS_CONFIG = {
  color: 'text-blue-700 dark:text-blue-300',
  bgColor: 'bg-blue-50 dark:bg-blue-900/40',
  borderColor: 'border-l-blue-500 dark:border-l-blue-400',
  labelKey: 'statusInProgress',
};

describe('cancelled の追加で他の状態が変わらないこと', () => {
  it('4状態の定義とアイコンは変わらない', () => {
    expect(statusConfig.todo).toEqual({
      color: 'text-zinc-700 dark:text-zinc-300',
      bgColor: 'bg-zinc-100 dark:bg-indigo-dark-800',
      borderColor: 'border-l-zinc-400 dark:border-l-zinc-600',
      labelKey: 'statusTodo',
    });
    expect(statusConfig['in-progress']).toEqual(IN_PROGRESS_CONFIG);
    expect(statusConfig.done).toEqual({
      color: 'text-green-700 dark:text-green-300',
      iconColor: 'text-green-500 dark:text-green-400',
      bgColor: 'bg-green-50 dark:bg-green-900/40',
      borderColor: 'border-l-green-500 dark:border-l-green-400',
      labelKey: 'statusDone',
    });
    expect(statusConfig.blocked).toEqual(IN_PROGRESS_CONFIG);
    expect(iconShape('todo')).toEqual(TODO_ICON);
    expect(iconShape('in-progress')).toEqual(IN_PROGRESS_ICON);
    expect(iconShape('blocked')).toEqual(IN_PROGRESS_ICON);
    expect(iconShape('done')).toEqual([
      ['svg', { class: 'w-4 h-4', fill: 'none', stroke: 'currentColor', viewBox: '0 0 24 24' }],
      [
        'path',
        {
          'stroke-linecap': 'round',
          'stroke-linejoin': 'round',
          'stroke-width': '2.5',
          d: 'M5 13l4 4L19 7',
        },
      ],
    ]);
  });

  it('定義に無い値は todo になる', () => {
    for (const status of ['', null, undefined, 'unknown', 'Cancelled', 'canceled']) {
      expect(resolveStatusConfig(status)).toBe(statusConfig.todo);
      expect(iconShape(status as string)).toEqual(TODO_ICON);
    }
  });
});

const CANCELLED_SUBTASK = {
  id: 2,
  title: 'Child',
  status: 'cancelled',
  priority: 'medium',
} as unknown as Task;

/** The status chip of a rendered subtask row (labelled, and not one of the toggle buttons). */
const expectCancelledChip = (row: React.ReactNode) => {
  const { unmount } = render(
    <NextIntlClientProvider locale="ja" messages={ja}>
      {row}
    </NextIntlClientProvider>,
  );
  const chip = screen.getByLabelText('取り消し', { selector: 'div' });
  expect(chip.className).toContain('text-zinc-600');
  expect(chip.querySelector('circle')).not.toBeNull();
  // Icon and colour only: the subtask rows get no visible wording.
  expect(screen.queryByText('取り消し')).not.toBeInTheDocument();
  unmount();
};

describe('cancelled', () => {
  it('cancelled は専用の定義とアイコンを持つ', () => {
    const noop = vi.fn();
    expectCancelledChip(
      <TaskCardSubtaskPanel subtasks={[CANCELLED_SUBTASK]} onStatusChange={noop} />,
    );
    expectCancelledChip(
      <SubtaskItem
        subtask={CANCELLED_SUBTASK}
        isEditing={false}
        isSelectionMode={false}
        isSelected={false}
        isParallelExecutionRunning={false}
        executionStatus={undefined}
        editingSubtaskTitle=""
        editingSubtaskDescription=""
        editingSubtaskPriority="medium"
        editingSubtaskEstimatedHours=""
        editingSubtaskActualHours=""
        onToggleSelection={noop}
        onStartEditing={noop}
        onSetEditingTitle={noop}
        onSetEditingDescription={noop}
        onSetEditingPriority={noop}
        onSetEditingEstimatedHours={noop}
        onSetEditingActualHours={noop}
        onSaveEdit={noop}
        onCancelEdit={noop}
        onUpdateStatus={noop}
      />,
    );
    expect(resolveStatusConfig('cancelled')).toEqual({
      color: 'text-zinc-600 dark:text-zinc-400',
      bgColor: 'bg-zinc-100 dark:bg-indigo-dark-800',
      borderColor: 'border-l-zinc-600 dark:border-l-zinc-400',
      labelKey: 'statusCancelled',
    });
    expect(iconShape('cancelled')).toEqual([
      ['svg', { class: 'w-4 h-4', fill: 'none', viewBox: '0 0 16 16' }],
      ['circle', { cx: '8', cy: '8', r: '6', stroke: 'currentColor', 'stroke-width': '2' }],
      [
        'line',
        {
          x1: '3.05',
          y1: '3.05',
          x2: '12.95',
          y2: '12.95',
          stroke: 'currentColor',
          'stroke-width': '2',
        },
      ],
    ]);
  });
});
