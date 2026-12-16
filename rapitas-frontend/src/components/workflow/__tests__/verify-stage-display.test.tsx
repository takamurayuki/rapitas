/**
 * verify-stage-display.test
 *
 * The post-verify stages on screen: a stage after the diff review is not worded
 * as 差分レビュー中, a stop names its stage and reason, and the state is
 * refreshed while it runs after verify_done.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { act, cleanup, render, renderHook, screen } from '@testing-library/react';
import { AutoRunProgressStrip } from '@/app/home/_components/AutoRunProgressStrip';
import { useWorkflowFiles } from '@/hooks/workflow/useWorkflowFiles';
import WorkflowStatusIndicator from '../WorkflowStatusIndicator';
import VerifyStageNotice from '../VerifyStageNotice';
import { VERIFY_REVIEW_TONE, effectiveVerifyReview } from '../viewer/verify-review';
import { usePostVerifyStore } from '@/stores/post-verify-store';
import { POST_VERIFY_STATES, readPostVerify } from '@/types/verify-delivery';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import jaAutoRun from '../../../../messages/fragments/ja/36-autoRun.json';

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
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const stopped = { stage: 'verification_gate', result: 'failed', reason: 'lint failed' } as const;

describe('stages after the diff review', () => {
  const messages = jaAutoRun.autoRun.postVerify as Record<string, string>;

  it.each(['checking', 'syncing', 'publishing'] as const)(
    'falls back to pr_preparing when postVerify is null (review %s)',
    (state) => {
      expect(effectiveVerifyReview('verify_done', state)).toBe(state);
      expect(VERIFY_REVIEW_TONE[state].badge).toContain('blue');
      const { container } = render(
        <WorkflowStatusIndicator status="verify_done" verifyReview={state} postVerify={null} />,
      );
      expect(container.textContent).toBe('postVerify.pr_preparing');
    },
  );

  it('unknown postVerify falls back to default', () => {
    const { container } = render(
      <WorkflowStatusIndicator status="in_progress" verifyReview="checking" postVerify="mystery" />,
    );
    expect(container.textContent).toBe('postVerify.pr_preparing');
  });

  it.each(POST_VERIFY_STATES)('badge renders label from table for postVerify=%s', (state) => {
    const { container } = render(
      <WorkflowStatusIndicator status="in_progress" postVerify={state} />,
    );
    expect(container.textContent).toBe(`postVerify.${state}`);
    expect(messages[state]).toBeTruthy();
    expect(messages[`${state}Tooltip`]).toBeTruthy();
  });

  // From the passed diff review to the end, no moment gives an empty word.
  it.each([
    ['in_progress', null, 'checking'],
    ['in_progress', 'pr_preparing', 'checking'],
    ['in_progress', 'ci_waiting', null],
    ['verify_done', 'pr_created_manual_merge', null],
    ['verify_done', 'done_manual_commit', null],
    ['completed', 'done', null],
    ['in_progress', undefined, 'publishing'],
  ] as const)(
    'badge text is non-empty at %s / %s / %s (zero or unreadable records)',
    (status, pv, review) => {
      const { container } = render(
        <WorkflowStatusIndicator status={status} verifyReview={review} postVerify={pv} />,
      );
      expect(container.textContent).not.toBe('');
    },
  );

  it('rework resets the badge to running: a send-back ignores a stale postVerify', () => {
    const { container } = render(
      <WorkflowStatusIndicator status="plan_approved" postVerify="ci_waiting" />,
    );
    expect(container.textContent).not.toContain('postVerify');
  });

  it('a pending diff review keeps its own word', () => {
    const { container } = render(
      <WorkflowStatusIndicator
        status="in_progress"
        verifyReview="pending"
        postVerify="ci_waiting"
      />,
    );
    expect(container.textContent).toBe('verifyReview.pending');
  });
});

describe('all six states mirror the backend table', () => {
  it('has exactly the states of the backend delivery table', () => {
    const src = readFileSync(
      resolve(
        __dirname,
        '../../../../../rapitas-backend/services/workflow/verify-stage/delivery-table.ts',
      ),
      'utf-8',
    );
    const block = src.slice(src.indexOf('POST_VERIFY_STATES = ['), src.indexOf('] as const'));
    const backend = [...block.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]);
    expect([...POST_VERIFY_STATES]).toEqual(backend);
  });
});

describe('VerifyStageNotice', () => {
  // The sentence ran past its frame; the blocked badge and its tooltip say it
  // (user request, 2026-12-09).
  it('row5 a failed stage after the diff review shows nothing', () => {
    const { container } = render(<VerifyStageNotice stop={stopped} />);
    expect(screen.queryByTestId('verify-stage-notice')).toBeNull();
    expect(container.textContent).toBe('');
  });

  it('row6 an interrupted stage is worded as cut off', () => {
    render(
      <VerifyStageNotice stop={{ stage: 'base_sync', result: 'interrupted', reason: null }} />,
    );
    expect(screen.getByTestId('verify-stage-notice').textContent).toContain(
      'verifyStop.interrupted',
    );
  });

  // NOTE: 「差分レビュー失敗」 stayed on the card after the bounce it described; the
  // rework count and the execution log carry it (user request, 2026-12-16).
  it('a diff-review stop shows nothing and has no message left behind', () => {
    const { container } = render(
      <VerifyStageNotice
        stop={{
          stage: 'diff_review',
          result: 'stopped',
          reason: '差分レビューがこの検証を止めました',
        }}
      />,
    );
    expect(container.textContent).toBe('');
    expect(screen.queryByTestId('verify-stage-notice')).toBeNull();
    expect(jaAutoRun.autoRun.verifyStop as Record<string, unknown>).not.toHaveProperty(
      'diffReviewFailed',
    );
  });

  it('a diff review cut off midway is still worded', () => {
    render(
      <VerifyStageNotice stop={{ stage: 'diff_review', result: 'interrupted', reason: '' }} />,
    );
    expect(screen.getByTestId('verify-stage-notice').textContent).toContain(
      'verifyStop.interrupted',
    );
  });

  it('renders nothing without a stop', () => {
    const { container } = render(<VerifyStageNotice stop={null} />);
    expect(container.textContent).toBe('');
  });
});

describe('AutoRunProgressStrip', () => {
  it('does not word the stop of the shown task', () => {
    render(
      <AutoRunProgressStrip
        status="running"
        currentTask={{
          id: 10,
          title: 'head task',
          status: 'in-progress',
          workflowStatus: 'verify_done',
          verifyStop: stopped,
        }}
        remainingCount={1}
        startedAt={null}
        themeId={5}
      />,
    );
    expect(screen.queryByTestId('verify-stage-notice')).toBeNull();
    expect(document.body.textContent).not.toContain('lint failed');
  });
});

describe('useWorkflowFiles', () => {
  const stub = (extra: Record<string, unknown>) =>
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        json: () =>
          Promise.resolve({
            research: { exists: false },
            question: { exists: false },
            plan: { exists: false },
            verify: { exists: false },
            workflowStatus: 'verify_done',
            ...extra,
          }),
      }),
    );

  it('keeps refreshing at verify_done while a stage runs and then reports the stop', async () => {
    vi.useFakeTimers();
    stub({ verifyReview: 'publishing' });
    const { result, unmount } = renderHook(() => useWorkflowFiles(1));
    await act(async () => {});
    expect(result.current.verifyReview).toBe('publishing');

    stub({ verifyStop: stopped });
    await act(async () => vi.advanceTimersByTime(10000));
    expect(result.current.verifyStop).toEqual(stopped);
    expect(result.current.verifyReview).toBeNull();
    unmount();
  });

  it('useWorkflowFiles exposes postVerify without extra fetch', async () => {
    stub({
      workflowStatus: 'in_progress',
      postVerify: { state: 'ci_waiting', running: true },
    });
    const { result, unmount } = renderHook(() => useWorkflowFiles(7));
    await act(async () => {});
    expect(result.current.postVerify).toBe('ci_waiting');
    expect((globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(1);
    unmount();
  });

  it('reads the real API object {state, running} and a bare string alike', () => {
    expect(readPostVerify({ state: 'ci_waiting', running: true })).toBe('ci_waiting');
    expect(readPostVerify('done')).toBe('done');
    expect(readPostVerify({ state: 'mystery' })).toBeNull();
    expect(readPostVerify(null)).toBeNull();
  });

  it('a malformed postVerify becomes null', async () => {
    stub({ workflowStatus: 'in_progress', postVerify: { x: 1 } });
    const { result, unmount } = renderHook(() => useWorkflowFiles(8));
    await act(async () => {});
    expect(result.current.postVerify).toBeNull();
    unmount();
  });

  it('clears the shared post-verify word when the viewer goes away', async () => {
    stub({
      workflowStatus: 'in_progress',
      postVerify: { state: 'ci_waiting', running: true },
    });
    const { unmount } = renderHook(() => useWorkflowFiles(9));
    await act(async () => {});
    expect(usePostVerifyStore.getState().byTask[9]).toBe('ci_waiting');
    unmount();
    expect(usePostVerifyStore.getState().byTask[9]).toBeNull();
  });
});
