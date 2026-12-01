/**
 * TaskWorkflowSection.verify-review.test
 *
 * Task 1688: the viewer reports the review state and the stage badge in the
 * section header shows it instead of 検証中.
 */
import { useEffect } from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import TaskWorkflowSection from '../TaskWorkflowSection';
import type { Task } from '@/types';

vi.mock('next-intl', () => {
  const t = (key: string) => key;
  return { useTranslations: () => t };
});
vi.mock('@/utils/api', () => ({ API_BASE_URL: 'http://test:3001' }));

const viewer = vi.hoisted(() => ({ review: null as 'pending' | 'held' | null }));
vi.mock('@/components/workflow/WorkflowViewer', () => ({
  default: function StubViewer({
    onVerifyReviewChange,
  }: {
    onVerifyReviewChange?: (review: 'pending' | 'held' | null) => void;
  }) {
    useEffect(() => onVerifyReviewChange?.(viewer.review), [onVerifyReviewChange]);
    return <div />;
  },
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function renderSection() {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ({ ok: false, json: async () => ({}) })),
  );
  render(
    <TaskWorkflowSection
      task={{ id: 1, title: 'Task', status: 'in-progress' } as Task}
      taskId={1}
      currentWorkflowStatus="in_progress"
      setCurrentWorkflowStatus={vi.fn()}
      isWorkflowLoading={false}
      workflowError={null}
      onPlanApprovalRequest={vi.fn()}
      setTask={vi.fn()}
    />,
  );
}

describe('TaskWorkflowSection — verify review', () => {
  it.each(['pending', 'held'] as const)('shows %s in the stage badge', async (review) => {
    viewer.review = review;
    renderSection();
    expect(await screen.findByText(`verifyReview.${review}`)).toBeTruthy();
    expect(screen.queryByText('statusIndicator.verifying')).toBeNull();
  });

  it('keeps 検証中 while no review is reported', () => {
    viewer.review = null;
    renderSection();
    expect(screen.getByText('statusIndicator.verifying')).toBeTruthy();
  });
});
