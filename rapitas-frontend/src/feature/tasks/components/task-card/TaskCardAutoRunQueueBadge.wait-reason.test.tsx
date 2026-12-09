/**
 * TaskCardAutoRunQueueBadge — wait reason of a 「次に着手」 task
 *
 * The card must say what a picked task waits for, which tasks it waits on, and
 * whether a person should step in; an unknown reason says so instead of a bare
 * 「次に着手」 (2026-12-06: 1819 sat on 「次に着手」 while a deploy wait waited
 * on a stuck task, and nothing on screen said it needed action).
 */
import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import TaskCardAutoRunQueueBadge from './TaskCardAutoRunQueueBadge';
import type { Task } from '@/types';
import ja from '../../../../../messages/fragments/ja/05-task.json';

// Resolve keys against the real Japanese fragment so the test reads the shipped text.
vi.mock('next-intl', () => ({
  useTranslations: (ns: string) => (key: string, values?: Record<string, string | number>) => {
    if (ns !== 'task') return key;
    const text = key
      .split('.')
      .reduce<unknown>((node, part) => (node as Record<string, unknown>)?.[part], ja.task);
    if (typeof text !== 'string') return key;
    return text.replace(/\{(\w+)\}/g, (_, v: string) => String(values?.[v]));
  },
}));

const pick = (reason: Task['autoRunWaitReason']): Task =>
  ({
    id: 1819,
    title: 'Task',
    status: 'todo',
    priority: 'high',
    createdAt: '2026-12-06T13:00:00Z',
    updatedAt: '2026-12-06T13:00:00Z',
    autoRunCurrent: true,
    autoRunWaitReason: reason,
  }) as Task;

describe('TaskCardAutoRunQueueBadge wait reason', () => {
  it.each([
    ['slot_full', '枠待ち'],
    ['restart_wait', '再起動待ち'],
    ['preparing', '起動の準備中'],
    ['between_phases', '次の段階へ'],
    ['dispatch_pending', '着手前の確認中'],
    ['unknown', '理由不明'],
  ] as const)('%s shows 「次に着手」 with the reason 「%s」', (kind, label) => {
    render(
      <TaskCardAutoRunQueueBadge
        task={pick({ kind, blockingTaskIds: [], since: null, needsAction: false })}
        isExecuting={false}
      />,
    );
    const badge = screen.getByTestId('next-up-wait-badge');
    expect(badge.textContent).toContain('次に着手');
    expect(badge.textContent).toContain(label);
    expect(badge.getAttribute('title')).toContain('待てば進みます');
    expect(screen.queryByText('要対応')).toBeNull();
  });

  const postSave = (reviewStage: 'pending' | 'checking', needsAction = false) =>
    pick({ kind: 'post_save', reviewStage, blockingTaskIds: [], since: null, needsAction });

  it('post_save は完了前の検査中とツールチップを出す', () => {
    render(<TaskCardAutoRunQueueBadge task={postSave('checking')} isExecuting={false} />);
    const badge = screen.getByTestId('next-up-wait-badge');
    expect(badge.textContent).toContain('完了前の検査中');
    expect(badge.getAttribute('title')).toBe(
      '差分レビューは合格しました。コミット・実行時の検査・develop の取り込み・PR の作成を進めています\n待てば進みます',
    );
  });

  it('審査前は差分レビュー中を出す', () => {
    render(<TaskCardAutoRunQueueBadge task={postSave('pending')} isExecuting={false} />);
    const badge = screen.getByTestId('next-up-wait-badge');
    expect(badge.textContent).toContain('差分レビュー中');
    expect(badge.textContent).not.toContain('完了前の検査中');
    expect(badge.getAttribute('title')).toBe(
      '別のモデルが変更の差分を読んで確かめています。合格すると完了前の検査に進みます\n待てば進みます',
    );
  });

  it.each(['pending', 'checking'] as const)('post_save（%s）が上限を超えたら要対応', (stage) => {
    render(<TaskCardAutoRunQueueBadge task={postSave(stage, true)} isExecuting={false} />);
    const badge = screen.getByTestId('next-up-wait-badge');
    expect(badge.textContent).toContain('要対応');
    expect(badge.getAttribute('title')).toContain('待っても進まない状態です');
  });

  it('names the tasks it waits on', () => {
    render(
      <TaskCardAutoRunQueueBadge
        task={pick({
          kind: 'slot_full',
          blockingTaskIds: [1806, 1820],
          since: null,
          needsAction: false,
        })}
        isExecuting={false}
      />,
    );
    expect(screen.getByTestId('next-up-wait-badge').textContent).toContain(
      '#1806, #1820 の終了待ち',
    );
  });

  it('a restart wait names the running tasks as what the restart waits for, not as a dependency', () => {
    render(
      <TaskCardAutoRunQueueBadge
        task={pick({
          kind: 'restart_wait',
          blockingTaskIds: [1707],
          since: null,
          needsAction: false,
        })}
        isExecuting={false}
      />,
    );
    const badge = screen.getByTestId('next-up-wait-badge');
    expect(badge.textContent).toContain('#1707 の終了後に再起動');
    expect(badge.textContent).not.toContain('の終了待ち');
    expect(badge.getAttribute('title')).toContain('依存しているわけではありません');
  });

  it('marks a wait that will not resolve by itself as 要対応', () => {
    render(
      <TaskCardAutoRunQueueBadge
        task={pick({
          kind: 'restart_wait',
          blockingTaskIds: [1806],
          since: '2026-12-06T13:21:04Z',
          needsAction: true,
        })}
        isExecuting={false}
      />,
    );
    const badge = screen.getByTestId('next-up-wait-badge');
    expect(badge.textContent).toContain('要対応');
    expect(badge.getAttribute('data-needs-action')).toBe('true');
    expect(badge.getAttribute('title')).toContain('待っても進まない状態です');
  });

  it('says 理由不明 when a picked task carries no reason at all', () => {
    render(<TaskCardAutoRunQueueBadge task={pick(null)} isExecuting={false} />);
    expect(screen.getByTestId('next-up-wait-badge').textContent).toContain('理由不明');
  });

  it.each<[string, Task['autoRunWaitReason']]>([
    ['no reason', null],
    [
      'an unknown reason',
      { kind: 'unknown', blockingTaskIds: [], since: null, needsAction: false },
    ],
  ])('shows nothing for a task that waits for an answer with %s', (_name, reason) => {
    const task = { ...pick(reason), workflowStatus: 'awaiting_question' } as Task;
    const { container } = render(<TaskCardAutoRunQueueBadge task={task} isExecuting={false} />);
    expect(container.textContent).toBe('');
  });

  it('shows nothing for a task that waits for an answer even with a known reason', () => {
    const task = {
      ...pick({ kind: 'restart_wait', blockingTaskIds: [], since: null, needsAction: false }),
      workflowStatus: 'awaiting_question',
    } as Task;
    const { container } = render(<TaskCardAutoRunQueueBadge task={task} isExecuting={false} />);
    expect(container.textContent).toBe('');
  });

  it('shows nothing for a task that waits for an approval', () => {
    const task = pick({
      kind: 'awaiting_approval',
      blockingTaskIds: [],
      since: null,
      needsAction: true,
    });
    const { container } = render(<TaskCardAutoRunQueueBadge task={task} isExecuting={false} />);
    expect(container.textContent).toBe('');
  });

  it('shows nothing while the task executes', () => {
    const { container } = render(
      <TaskCardAutoRunQueueBadge
        task={pick({ kind: 'preparing', blockingTaskIds: [], since: null, needsAction: true })}
        isExecuting
      />,
    );
    expect(container.textContent).toBe('');
  });
});
