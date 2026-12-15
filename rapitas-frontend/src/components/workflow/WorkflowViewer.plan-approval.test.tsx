/**
 * WorkflowViewer.plan-approval.test
 *
 * A plan still at plan_created must offer the approve action even when
 * auto-approve is on: reaching the screen in that state means the backend held
 * the plan for a person (task 1791 sat with no way to approve it, 2026-12-05).
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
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

afterEach(() => vi.unstubAllGlobals());

// User request, 2026-12-09: the banner button approves at once, with no dialog.
describe('WorkflowViewer — the banner button approves the plan itself', () => {
  const arm = (response: { ok: boolean; body: unknown }) => {
    const fetchMock = vi.fn(async () => ({ ok: response.ok, json: async () => response.body }));
    vi.stubGlobal('fetch', fetchMock);
    armHook('plan_created');
    const onPlanApprovalRequest = vi.fn();
    const onStatusChange = vi.fn();
    render(
      <WorkflowViewer
        taskId={1889}
        onPlanApprovalRequest={onPlanApprovalRequest}
        onStatusChange={onStatusChange}
      />,
    );
    return { fetchMock, onPlanApprovalRequest, onStatusChange };
  };

  it('sends the approval and reports the new status, without opening the dialog', async () => {
    const h = arm({ ok: true, body: { success: true, workflowStatus: 'plan_approved' } });
    fireEvent.click(screen.getByRole('button', { name: 'approvePlan' }));
    await waitFor(() => expect(h.onStatusChange).toHaveBeenCalledWith('plan_approved'));
    const [url, init] = h.fetchMock.mock.calls[0] as unknown as [string, { body: string }];
    expect(url).toBe('http://test:3001/workflow/tasks/1889/approve-plan');
    expect(JSON.parse(init.body)).toEqual({ approved: true });
    expect(h.onPlanApprovalRequest).not.toHaveBeenCalled();
    expect(screen.queryByText('reviewAndApprove')).toBeNull();
  });

  it('shows why the approval was refused and leaves the status alone', async () => {
    const h = arm({ ok: false, body: { error: '計画が広がっています' } });
    fireEvent.click(screen.getByRole('button', { name: 'approvePlan' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('計画が広がっています');
    expect(h.onStatusChange).not.toHaveBeenCalled();
  });
});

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
