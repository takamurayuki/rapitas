/**
 * WorkflowViewer.plan-approval.test
 *
 * A plan still at plan_created must offer the approve action even when
 * auto-approve is on: reaching the screen in that state means the backend held
 * the plan for a person (task 1791 sat with no way to approve it, 2026-12-05).
 */
import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import WorkflowViewer from './WorkflowViewer';

vi.mock('next-intl', () => ({
  useTranslations: () => (key: string) => key,
}));

vi.mock('lucide-react', async (importOriginal) => {
  const { buildLucideMock } = await import('@/__tests__/helpers/lucide-react-mock');
  return buildLucideMock(importOriginal);
});

vi.mock('@/utils/api', () => ({ API_BASE_URL: 'http://test:3001' }));

vi.mock('./useWorkflowViewer', () => ({ useWorkflowViewer: vi.fn() }));
vi.mock('./implementation/useImplementationSummary', () => ({
  useImplementationSummary: () => ({
    summary: null,
    error: false,
    isLoading: true,
    refetch: vi.fn(),
  }),
}));

import { useWorkflowViewer } from './useWorkflowViewer';

const PLAN = { exists: true, content: '# 計画', lastModified: null };

function armHook(effectiveStatus: string) {
  vi.mocked(useWorkflowViewer).mockReturnValue({
    activeTab: 'plan',
    setActiveTab: vi.fn(),
    files: {
      research: { exists: true, content: '# 調査', lastModified: null },
      plan: PLAN,
      question: { exists: false, content: null, lastModified: null },
      verify: { exists: false, content: null, lastModified: null },
    },
    isLoading: false,
    error: null,
    refetch: vi.fn(),
    workflowPath: null,
    effectiveStatus: effectiveStatus as never,
    applyResolvedQuestionStatus: vi.fn(),
    isAdvancing: false,
    advanceError: null,
    setAdvanceError: vi.fn(),
    roles: [],
    autoComplexityAnalysis: false,
    isPolling: false,
    activeFile: PLAN,
    tabStatus: { research: true, question: false, plan: true, verify: false },
    handleAdvance: vi.fn(),
    handleAnalysisComplete: vi.fn(),
  } as never);
}

describe('WorkflowViewer — plan approval with auto-approve on', () => {
  it.each([
    { autoApprovePlan: false, status: 'plan_created', shown: true },
    { autoApprovePlan: true, status: 'plan_created', shown: true },
    { autoApprovePlan: true, status: 'plan_approved', shown: false },
  ])(
    'autoApprovePlan=$autoApprovePlan, $status → approval prompt shown=$shown',
    ({ autoApprovePlan, status, shown }) => {
      armHook(status);

      render(
        <WorkflowViewer
          taskId={1791}
          onPlanApprovalRequest={vi.fn()}
          autoApprovePlan={autoApprovePlan}
        />,
      );

      expect(screen.queryAllByText('planApprovalRequired').length > 0).toBe(shown);
    },
  );
});
