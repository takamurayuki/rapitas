/**
 * TaskCard retry error text tests
 *
 * Which message the error toast gets when POST /tasks/:id/retry is refused.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import TaskCard from '../TaskCard';
import type { Task, Status, Priority } from '@/types';

const { showToast } = vi.hoisted(() => ({ showToast: vi.fn() }));

vi.mock('@/components/ui/toast/ToastContainer', () => ({
  useToast: () => ({ showToast }),
}));

vi.mock('@/components/ui/dialog/ConfirmDialogProvider', () => ({
  useConfirmDialog: () => vi.fn().mockResolvedValue(false),
}));

vi.mock('@/stores/execution-state-store', () => ({
  useExecutionStateStore: (selector: (state: unknown) => unknown) =>
    selector({
      getExecutingTaskStatus: () => null,
      getExecutingTaskStartedAt: () => null,
      getExecutingTaskActiveMs: () => 0,
      executingTasks: new Map(),
    }),
}));

vi.mock('next-intl', () => ({
  useTranslations: () => (key: string) => key,
}));

vi.mock('@/lib/logger', () => ({
  createLogger: () => ({ info: vi.fn(), error: vi.fn(), warn: vi.fn() }),
}));

vi.mock('@/lib/api-client', () => ({ prefetch: vi.fn() }));

vi.mock('@/utils/api', () => ({ API_BASE_URL: 'http://localhost:3001' }));

vi.mock('@/feature/tasks/components/priority/PriorityIcon', () => ({ default: () => null }));

vi.mock('@/feature/tasks/components/status/TaskStatusChange', () => ({ default: () => null }));

vi.mock('@/feature/tasks/components/status/SubtaskStatusButtons', () => ({ default: () => null }));

const task: Task = {
  id: 7,
  title: 'halted task',
  status: 'blocked' as Status,
  priority: 'medium' as Priority,
  createdAt: '2026-12-28T00:00:00.000Z',
  updatedAt: '2026-12-28T00:00:00.000Z',
} as Task;

const REFUSAL = 'やり直せません。POST /workflow/tasks/:id/release-halt で解いてください。';

async function clickRetry(fetchMock: ReturnType<typeof vi.fn>) {
  vi.stubGlobal('fetch', fetchMock);
  render(<TaskCard task={task} onTaskClick={vi.fn()} onStatusChange={vi.fn()} />);
  fireEvent.click(screen.getByRole('button', { name: 'taskCard.retryAriaLabel' }));
  await waitFor(() => expect(showToast).toHaveBeenCalled());
}

const response = (status: number, json: () => Promise<unknown>) =>
  vi.fn().mockResolvedValue({ ok: false, status, json });

describe('TaskCard retry failure text', () => {
  beforeEach(() => {
    showToast.mockClear();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('409 のときは返事の error の文を出す', async () => {
    await clickRetry(response(409, () => Promise.resolve({ error: REFUSAL })));
    expect(showToast).toHaveBeenCalledWith(REFUSAL, 'error');
  });

  it('409 で本文が読めないときは固定文言を出す', async () => {
    await clickRetry(response(409, () => Promise.reject(new Error('not json'))));
    expect(showToast).toHaveBeenCalledWith('taskCard.retryFailed', 'error');
  });

  it.each([
    ['本文が null', null],
    ['error が無い', {}],
    ['error が空文字', { error: '' }],
    ['error が文字列でない', { error: 1 }],
  ])('409 で%sときは固定文言を出す', async (_label, body) => {
    await clickRetry(response(409, () => Promise.resolve(body)));
    expect(showToast).toHaveBeenCalledWith('taskCard.retryFailed', 'error');
  });

  it('409 以外の失敗は固定文言を出す', async () => {
    await clickRetry(response(400, () => Promise.resolve({ error: REFUSAL })));
    expect(showToast).toHaveBeenCalledWith('taskCard.retryFailed', 'error');
  });

  it('通信の失敗は固定文言を出す', async () => {
    await clickRetry(vi.fn().mockRejectedValue(new Error('offline')));
    expect(showToast).toHaveBeenCalledWith('taskCard.retryFailed', 'error');
  });
});
