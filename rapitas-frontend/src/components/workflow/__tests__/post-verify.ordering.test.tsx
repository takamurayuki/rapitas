/**
 * post-verify.ordering.test
 *
 * Late replies must not write another task's state (R1) or revive the shared
 * store after unmount (R2), and a passed verification with no other signal is
 * still worded (R3). Real hook, real badges; only fetch and translations are fake.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { act, cleanup, render, renderHook } from '@testing-library/react';
import { useWorkflowFiles } from '@/hooks/workflow/useWorkflowFiles';
import { usePostVerifyStore } from '@/stores/post-verify-store';
import WorkflowStatusIndicator from '../WorkflowStatusIndicator';
import VerifyStageNotice from '../VerifyStageNotice';
import TaskCardAutoRunQueueBadge from '@/feature/tasks/components/task-card/TaskCardAutoRunQueueBadge';
import type { Task } from '@/types';

vi.mock('next-intl', () => {
  const t = (key: string, params?: Record<string, unknown>) =>
    `${key}${params ? JSON.stringify(params) : ''}`;
  return { useTranslations: () => t };
});
vi.mock('lucide-react', async (importOriginal) => {
  const { buildLucideMock } = await import('@/__tests__/helpers/lucide-react-mock');
  return buildLucideMock(importOriginal);
});
vi.mock('@/utils/api', () => ({ API_BASE_URL: 'http://test:3001' }));
vi.mock('@/lib/sse/shared-event-source', () => ({
  sharedEventSource: { subscribe: () => () => {} },
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  usePostVerifyStore.setState({ byTask: {} });
});

const body = (extra: Record<string, unknown>) => ({
  research: { exists: false },
  question: { exists: false },
  plan: { exists: false },
  verify: { exists: false },
  workflowStatus: 'in_progress',
  ...extra,
});

/** A fetch whose reply per task id is released by hand. */
function controlledFetch() {
  const waiting = new Map<number, (v: unknown) => void>();
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string) => {
      const id = Number(/tasks\/(\d+)\/files/.exec(url)?.[1]);
      return new Promise((resolve) => waiting.set(id, resolve));
    }),
  );
  const reply = (id: number, extra: Record<string, unknown>) =>
    act(async () => {
      waiting.get(id)?.({ ok: true, json: () => Promise.resolve(body(extra)) });
    });
  return { reply };
}

describe('useWorkflowFiles late replies', () => {
  it('drops stale response after task switch', async () => {
    const { reply } = controlledFetch();
    const { result, rerender } = renderHook(({ id }) => useWorkflowFiles(id), {
      initialProps: { id: 1 },
    });
    rerender({ id: 2 });
    await reply(2, { workflowStatus: 'in_progress' });
    await reply(1, { postVerify: { state: 'ci_waiting', running: true } });
    expect(result.current.postVerify).toBeNull();
    expect(usePostVerifyStore.getState().byTask[1] ?? null).toBeNull();
  });

  it('does not revive store after unmount', async () => {
    const { reply } = controlledFetch();
    const { unmount } = renderHook(() => useWorkflowFiles(3));
    unmount();
    await reply(3, { postVerify: { state: 'ci_waiting', running: true } });
    expect(usePostVerifyStore.getState().byTask[3] ?? null).toBeNull();
  });

  it('keeps updating on same task', async () => {
    const { reply } = controlledFetch();
    const { result } = renderHook(() => useWorkflowFiles(4));
    await reply(4, { postVerify: { state: 'ci_waiting', running: true } });
    expect(result.current.postVerify).toBe('ci_waiting');
    expect(usePostVerifyStore.getState().byTask[4]).toBe('ci_waiting');
  });
});

describe('unreadable records still get a word', () => {
  const rejecting = () =>
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.reject(new Error('network'))),
    );

  it('initial fetch reject: hook values drive both badges to pr_preparing', async () => {
    rejecting();
    const { result } = renderHook(() => useWorkflowFiles(7));
    await act(async () => {});
    expect(result.current.postVerify).toBeNull();
    const props = { postVerify: result.current.postVerify };
    const text = render(<WorkflowStatusIndicator status="verify_done" {...props} />).container
      .textContent;
    expect(text).toContain('postVerify.pr_preparing');
    const cardText = render(
      <TaskCardAutoRunQueueBadge
        task={{ id: 7, title: 't', status: 'in-progress', workflowStatus: 'verify_done' } as Task}
        isExecuting={false}
      />,
    ).container.textContent;
    expect(cardText).toBe('postVerify.pr_preparing');
  });

  it('success then reject keeps the last value', async () => {
    const ok = {
      ok: true,
      json: () => Promise.resolve(body({ postVerify: { state: 'ci_waiting', running: true } })),
    };
    const fetchMock = vi.fn().mockResolvedValueOnce(ok).mockRejectedValue(new Error('network'));
    vi.stubGlobal('fetch', fetchMock);
    const { result } = renderHook(() => useWorkflowFiles(8));
    await act(async () => {});
    expect(result.current.postVerify).toBe('ci_waiting');
    await act(async () => {
      await result.current.refetch?.();
    });
    expect(result.current.postVerify).toBe('ci_waiting');
  });

  it('deduplicates in-flight fetch for the same task', async () => {
    const { reply } = controlledFetch();
    const { result } = renderHook(() => useWorkflowFiles(9));
    await act(async () => {
      void result.current.refetch();
    });
    expect((globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(1);
    await reply(9, {});
  });
});

describe('a passed verification is always worded', () => {
  const badge = (props: Record<string, unknown>) =>
    render(<WorkflowStatusIndicator status="verify_done" {...props} />).container.textContent;

  it('falls back to pr_preparing on verify_done with all inputs null', () => {
    expect(badge({ verifyReview: null, postVerify: null })).toBe('postVerify.pr_preparing');
  });

  it('badge text is non-empty when records unreadable (undefined inputs)', () => {
    expect(badge({})).toBe('postVerify.pr_preparing');
  });

  it('stop notice wins over fallback label', () => {
    expect(badge({ hasVerifyStop: true })).not.toContain('postVerify');
  });

  it('a finished task gets no preparing word', () => {
    expect(badge({ taskStatus: 'done' })).not.toContain('postVerify');
  });

  it('completed shows done not preparing', () => {
    const text = render(<WorkflowStatusIndicator status="completed" />).container.textContent;
    expect(text).not.toContain('postVerify.pr_preparing');
  });

  it('in_progress with no post verify stays verifying', () => {
    const text = render(<WorkflowStatusIndicator status="in_progress" />).container.textContent;
    expect(text).not.toContain('postVerify');
  });

  const card = (fields: Partial<Task>) =>
    render(
      <TaskCardAutoRunQueueBadge
        task={
          {
            id: 1,
            title: 't',
            status: 'in-progress',
            workflowStatus: 'verify_done',
            ...fields,
          } as Task
        }
        isExecuting={false}
      />,
    ).container.textContent;

  it('badge renders pr_preparing when all inputs are null on verify_done (card)', () => {
    expect(card({})).toBe('postVerify.pr_preparing');
  });

  it('a picked task on verify_done shows the word, not 理由不明', () => {
    const text = card({ autoRunCurrent: true });
    expect(text).toContain('postVerify.pr_preparing');
    expect(text).not.toContain('unknown');
  });

  it.each(['done', 'blocked'] as const)('a %s task shows no preparing word', (status) => {
    expect(card({ status: status as Task['status'] })).toBe('');
  });
});

describe('stop notice only when halted', () => {
  // NOTE: The stage-and-reason sentence ran past its frame; the blocked badge and its
  // tooltip carry a later stage's stop instead (user request, 2026-12-09, e2e76a0d0).
  it.each(['stopped', 'held', 'failed'] as const)(
    'a later stage halted as %s is not worded; the badge says it',
    (result) => {
      const { container } = render(
        <VerifyStageNotice stop={{ stage: 'push', result, reason: 'why-it-stopped' }} />,
      );
      expect(container.textContent).toBe('');
    },
  );

  it('a failed diff review is the short phrase', () => {
    const { container } = render(
      <VerifyStageNotice stop={{ stage: 'diff_review', result: 'failed', reason: 'x' }} />,
    );
    expect(container.textContent).toBe('verifyStop.diffReviewFailed');
  });

  it('no stage name on healthy progress', () => {
    const { container } = render(<VerifyStageNotice stop={null} />);
    expect(container.textContent).toBe('');
  });
});
