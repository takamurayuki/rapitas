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
  it.each(['checking', 'syncing', 'publishing'] as const)(
    '%s is not worded as the diff review',
    (state) => {
      expect(effectiveVerifyReview('verify_done', state)).toBe(state);
      expect(VERIFY_REVIEW_TONE[state].badge).toContain('blue');
      const { container } = render(
        <WorkflowStatusIndicator status="verify_done" verifyReview={state} />,
      );
      expect(container.textContent).toBe(`verifyReview.${state}`);
      const messages = jaAutoRun.autoRun.verifyReview as Record<string, string>;
      expect(messages[state]).toBeTruthy();
      expect(messages[state]).not.toContain('差分レビュー中');
      expect(messages[`${state}Tooltip`]).toBeTruthy();
    },
  );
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

  // The reason is only 「差分レビューがこの検証を止めました」; the findings are in the log.
  it('a diff-review stop is the short phrase, without the stage sentence or reason', () => {
    render(
      <VerifyStageNotice
        stop={{
          stage: 'diff_review',
          result: 'stopped',
          reason: '差分レビューがこの検証を止めました',
        }}
      />,
    );
    expect(screen.getByTestId('verify-stage-notice').textContent).toBe(
      'verifyStop.diffReviewFailed',
    );
    expect((jaAutoRun.autoRun.verifyStop as Record<string, unknown>).diffReviewFailed).toBe(
      '差分レビュー失敗',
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
});
