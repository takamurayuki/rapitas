/**
 * CiRepairHoldBanner — 保留の表示、取り直しによる消去、取得の停止と、
 * TaskWorkflowSection への組み込みを検証する。
 */
import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Task } from '@/types';
import ja from '../../../../../../messages/fragments/ja/36-autoRun.json';
import TaskWorkflowSection from '../TaskWorkflowSection';
import CiRepairHoldBanner from './CiRepairHoldBanner';

vi.mock('next-intl', () => ({
  useTranslations: () => (key: string, values?: Record<string, string | number>) => {
    const [group, name] = key.split('.');
    if (group !== 'ciRepairHold') return key;
    const text = (ja.autoRun.ciRepairHold as Record<string, string>)[name];
    return text.replace(/\{(\w+)\}/g, (_, v: string) => String(values?.[v]));
  },
}));
vi.mock('@/utils/api', () => ({ API_BASE_URL: 'http://test:3001' }));
vi.mock('@/components/workflow/WorkflowViewer', () => ({
  default: () => <div data-testid="workflow-viewer" />,
}));

const HELD = /CIの修正の割り込みで保留中/;
const mockFetch = vi.fn();

const reply = (hold: unknown) => ({
  ok: true,
  json: () => Promise.resolve({ id: 1, autoRunCiRepairHold: hold }),
});

const taskCalls = () =>
  mockFetch.mock.calls.filter(([url]) => url === 'http://test:3001/tasks/1').length;

const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

beforeEach(() => {
  vi.useFakeTimers();
  mockFetch.mockReset();
  vi.stubGlobal('fetch', mockFetch);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('CiRepairHoldBanner', () => {
  it('非保留では何も表示せず、取得もしない', async () => {
    const { container } = render(<CiRepairHoldBanner taskId={1} hold={null} />);
    await advance(60_000);
    expect(container).toBeEmptyDOMElement();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('保留中は待ち先タスクへのリンクを表示する', () => {
    render(<CiRepairHoldBanner taskId={1} hold={{ repairTaskId: 1554 }} />);
    expect(screen.getByRole('link', { name: HELD })).toHaveAttribute(
      'href',
      '/tasks/1554?showHeader=true',
    );
    expect(screen.getByText(HELD)).toHaveTextContent('#1554');
  });

  it('待ち先が分からないときはリンクなしで保留を表示する', () => {
    render(<CiRepairHoldBanner taskId={1} hold={{ repairTaskId: null }} />);
    expect(screen.getByText(ja.autoRun.ciRepairHold.card)).toBeInTheDocument();
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('10秒ごとに取り直し、再開の応答で消えて取得が止まる', async () => {
    const hold = { repairTaskId: 1554 };
    mockFetch.mockResolvedValueOnce(reply(hold)).mockResolvedValue(reply(null));
    const { rerender } = render(<CiRepairHoldBanner taskId={1} hold={hold} />);

    await advance(9_999);
    expect(taskCalls()).toBe(0);
    await advance(1);
    expect(taskCalls()).toBe(1);
    expect(screen.getByText(HELD)).toBeInTheDocument();
    await advance(10_000);
    expect(screen.queryByText(HELD)).toBeNull();

    // 同じ props の再描画で、古い保留が戻らない。
    rerender(<CiRepairHoldBanner taskId={1} hold={hold} />);
    await advance(60_000);
    expect(screen.queryByText(HELD)).toBeNull();
    expect(taskCalls()).toBe(2);
  });

  it('取得の失敗や注釈のない応答では表示を保ち、次の周期で再試行する', async () => {
    mockFetch
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ ok: false, json: () => Promise.resolve({}) })
      .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ id: 1 }) })
      .mockResolvedValue(reply(null));
    render(<CiRepairHoldBanner taskId={1} hold={{ repairTaskId: 1554 }} />);
    for (let i = 0; i < 3; i++) {
      await advance(10_000);
      expect(screen.getByText(HELD)).toBeInTheDocument();
    }
    await advance(10_000);
    expect(screen.queryByText(HELD)).toBeNull();
  });

  it('親の task が更新されると表示を置き換え、注釈のない更新では保つ', async () => {
    const { rerender } = render(<CiRepairHoldBanner taskId={1} hold={null} />);
    rerender(<CiRepairHoldBanner taskId={1} hold={{ repairTaskId: 1554 }} />);
    expect(screen.getByText(HELD)).toHaveTextContent('#1554');
    rerender(<CiRepairHoldBanner taskId={1} hold={undefined} />);
    expect(screen.getByText(HELD)).toBeInTheDocument();
    rerender(<CiRepairHoldBanner taskId={1} hold={null} />);
    expect(screen.queryByText(HELD)).toBeNull();
  });

  it('親の更新より後に届いた古い取り直しの応答は捨てる', async () => {
    let resolveStale: (value: unknown) => void = () => {};
    mockFetch.mockImplementationOnce(() => new Promise((resolve) => (resolveStale = resolve)));
    const { rerender } = render(<CiRepairHoldBanner taskId={1} hold={{ repairTaskId: 1554 }} />);
    await advance(10_000);
    rerender(<CiRepairHoldBanner taskId={1} hold={{ repairTaskId: 1600 }} />);
    await act(async () => resolveStale(reply(null)));
    expect(screen.getByText(HELD)).toHaveTextContent('#1600');
  });

  it('アンマウント後は取得しない', async () => {
    const { unmount } = render(<CiRepairHoldBanner taskId={1} hold={{ repairTaskId: 1554 }} />);
    unmount();
    await advance(60_000);
    expect(mockFetch).not.toHaveBeenCalled();
  });
});

describe('TaskWorkflowSection の保留表示', () => {
  const section = (hold: Task['autoRunCiRepairHold']) => (
    <TaskWorkflowSection
      task={{ id: 1, title: 'Task', status: 'in-progress', autoRunCiRepairHold: hold } as Task}
      taskId={1}
      currentWorkflowStatus="in_progress"
      setCurrentWorkflowStatus={vi.fn()}
      isWorkflowLoading={false}
      workflowError={null}
      onPlanApprovalRequest={vi.fn()}
      setTask={vi.fn()}
    />
  );

  it('保留の task を渡すと待ち先を表示し、再開の task で消える', async () => {
    mockFetch.mockResolvedValue({ ok: false, json: () => Promise.resolve({}) });
    const { rerender } = render(section({ repairTaskId: 1554 }));
    await advance(0);
    expect(screen.getByText(HELD)).toHaveTextContent('#1554');

    rerender(section(null));
    expect(screen.queryByText(HELD)).toBeNull();
  });
});
