/**
 * TaskCardAutoRunQueueBadge — post-verify stage
 *
 * The task's boundary table: while the verified work is delivered the card says
 * one coarse word from the verify-delivery table (PR 準備中 / CI 待ち / ...), and otherwise shows what it showed before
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

const WORDS = autoRun.autoRun.postVerify;

describe('TaskCardAutoRunQueueBadge publication stage', () => {
  it.each([
    ['check', WORDS.pr_preparing],
    ['sync', WORDS.pr_preparing],
    ['recheck', WORDS.pr_preparing],
    ['publish', WORDS.pr_preparing],
  ] as const)('段階 %s は粗い言葉 1 つにまとまる', (publicationStage, text) => {
    const { container } = show({ publicationStage });
    expect(container.textContent).toBe(text);
  });

  it('公開の終了後は CI 待ちに戻る', () => {
    const { container } = show({ publicationStage: null, autoRunAwaitingCi: true });
    expect(container.textContent).toBe(WORDS.ci_waiting);
    expect(container.textContent).not.toContain('完了前の検査中');
  });

  it('badge text is non-empty with zero stage records (postVerify null, stage present)', () => {
    const { container } = show({ publicationStage: 'sync', postVerify: null });
    expect(container.textContent).toBe(WORDS.pr_preparing);
  });

  it('unknown postVerify falls back to default', () => {
    const { container } = show({ publicationStage: 'sync', postVerify: 'mystery' });
    expect(container.textContent).toBe(WORDS.pr_preparing);
  });

  it.each([
    'pr_preparing',
    'ci_waiting',
    'committing',
    'pr_created_manual_merge',
    'done_manual_commit',
  ] as const)('badge renders label from table for postVerify=%s', (postVerify) => {
    const { container } = show({ postVerify });
    expect(container.textContent).toBe(WORDS[postVerify]);
    expect(container.textContent).not.toBe('');
  });

  it('実 API の {state, running} を読む', () => {
    const { container } = show({ postVerify: { state: 'ci_waiting', running: true } });
    expect(container.textContent).toBe(WORDS.ci_waiting);
  });

  it('終わった状態（完了）は札を出さない', () => {
    const { container } = show({ postVerify: 'done' });
    expect(container.textContent).toBe('');
  });

  it('作業中でない状態（PR 作成済み）は進行中の点を出さない', () => {
    show({ postVerify: 'pr_created_manual_merge' });
    expect(screen.getByTestId('post-verify-badge').querySelector('span')).toBeNull();
  });

  it('再検査の失敗では段階を出さない', () => {
    const { container } = show({ status: 'blocked' as Task['status'], publicationStage: null });
    expect(container.textContent).toBe('');
  });

  it('実行中は段階を出さない', () => {
    const { container } = show({ publicationStage: 'sync', autoRunCurrent: true }, true);
    expect(container.textContent).toBe('');
  });

  it('選ばれたタスクは「次に着手」の札の理由を粗い言葉にし、要対応を保つ', () => {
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
    expect(badge.textContent).toContain(WORDS.pr_preparing);
    expect(badge.textContent).not.toContain('次の段階へ');
    expect(badge.textContent).toContain('要対応');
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
