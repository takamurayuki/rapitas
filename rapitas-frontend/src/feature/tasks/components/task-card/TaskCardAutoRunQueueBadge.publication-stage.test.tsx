/**
 * TaskCardAutoRunQueueBadge — post-verify stage
 *
 * The task's boundary table: while the verified work is delivered the card says
 * 「完了前の検査中」 with the step, and otherwise shows what it showed before
 * (2026-12-08: 1839 looked like it held a slot and did nothing for 7 minutes).
 * `publicationStage` is the value the task list serves
 * (workflow-auto-commit.card-stage.test.ts).
 */
import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import TaskCardAutoRunQueueBadge from './TaskCardAutoRunQueueBadge';
import type { Task } from '@/types';
import task05 from '../../../../../messages/fragments/ja/05-task.json';
import autoRun from '../../../../../messages/fragments/ja/36-autoRun.json';

// Resolve keys against the real Japanese fragments so the test reads the shipped text.
vi.mock('next-intl', () => ({
  useTranslations: (ns: 'task' | 'autoRun') => (key: string) => {
    const root: unknown = ns === 'task' ? task05.task : autoRun.autoRun;
    const text = key
      .split('.')
      .reduce<unknown>((node, part) => (node as Record<string, unknown>)?.[part], root);
    return typeof text === 'string' ? text : key;
  },
}));

const card = (fields: Partial<Task>): Task =>
  ({
    id: 1850,
    title: 'Task',
    status: 'in-progress',
    priority: 'high',
    createdAt: '2026-12-08T00:00:00Z',
    updatedAt: '2026-12-08T00:00:00Z',
    ...fields,
  }) as Task;

const show = (fields: Partial<Task>, isExecuting = false) =>
  render(<TaskCardAutoRunQueueBadge task={card(fields)} isExecuting={isExecuting} />);

describe('TaskCardAutoRunQueueBadge publication stage', () => {
  it.each([
    ['境界1 取り込み中は取り込みを表示する', 'sync', '完了前の検査中（取り込み）'],
    ['境界2 再検査中は再検査を表示する', 'recheck', '完了前の検査中（再検査）'],
    ['境界3 公開中は PR 作成を表示する', 'publish', '完了前の検査中（PR 作成）'],
    ['取り込み前の検査は検査を表示する', 'check', '完了前の検査中（検査）'],
  ] as const)('%s', (_name, publicationStage, text) => {
    const { container } = show({ publicationStage });
    expect(container.textContent).toBe(text);
  });

  it('境界4 公開の終了後は CI 待ちに戻る', () => {
    const { container } = show({ publicationStage: null, autoRunAwaitingCi: true });
    expect(container.textContent).toBe(autoRun.autoRun.awaitingCi.card);
    expect(container.textContent).not.toContain('完了前の検査中');
  });

  it('境界5 再検査の失敗では段階を出さない', () => {
    const { container } = show({ status: 'blocked' as Task['status'], publicationStage: null });
    expect(container.textContent).toBe('');
  });

  it('境界6 実行中は段階を出さない', () => {
    const { container } = show({ publicationStage: 'sync', autoRunCurrent: true }, true);
    expect(container.textContent).toBe('');
  });

  it('選ばれたタスクは「次に着手」の札の理由を段階にし、要対応を保つ', () => {
    show({
      publicationStage: 'recheck',
      autoRunCurrent: true,
      autoRunWaitReason: {
        kind: 'between_phases',
        blockingTaskIds: [],
        since: null,
        needsAction: true,
      },
    });
    const badge = screen.getByTestId('next-up-wait-badge');
    expect(badge.textContent).toContain('次に着手');
    expect(badge.textContent).toContain('完了前の検査中（再検査）');
    expect(badge.textContent).not.toContain('次の段階へ');
    expect(badge.textContent).toContain('要対応');
  });

  it('段階は CI 待ちより優先する（障害後の再開）', () => {
    const { container } = show({ publicationStage: 'publish', autoRunAwaitingCi: true });
    expect(container.textContent).toBe('完了前の検査中（PR 作成）');
  });

  it('CI 修正の保留は段階より優先する', () => {
    const { container } = show({
      publicationStage: 'publish',
      autoRunCiRepairHold: { repairTaskId: null },
    });
    expect(container.textContent).toBe(autoRun.autoRun.ciRepairHold.card);
  });

  it('一覧に無い値は段階として扱わない', () => {
    const { container } = show({
      publicationStage: 'deploy' as Task['publicationStage'],
      autoRunQueued: true,
    });
    expect(container.textContent).toBe(task05.task.taskCard.autoRunQueued);
  });
});
