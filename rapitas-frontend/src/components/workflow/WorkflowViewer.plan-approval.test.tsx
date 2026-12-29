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

function armHook(effectiveStatus: string, plan = PLAN) {
  vi.mocked(useWorkflowViewer).mockReturnValue({
    activeTab: 'plan',
    setActiveTab: vi.fn(),
    files: {
      research: { exists: true, content: '# 調査', lastModified: null },
      plan,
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
    activeFile: plan,
    tabStatus: { research: true, question: false, plan: true, verify: false },
    handleAdvance: vi.fn(),
    handleAnalysisComplete: vi.fn(),
  } as never);
}

afterEach(() => vi.unstubAllGlobals());

/** Stubs both calls the screen makes: the override targets (GET) and the approval (POST). */
function stubApprovalFetch(approval: { ok: boolean; body: unknown }, schemaPaths: string[] = []) {
  const fetchMock = vi.fn(async (url: string) =>
    url.endsWith('/approve-plan')
      ? { ok: approval.ok, json: async () => approval.body }
      : { ok: true, json: async () => ({ success: true, schemaPaths }) },
  );
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

/** The banner's approve button, once the targets have been read. */
async function readyApproveButton() {
  const button = screen.getByRole('button', { name: 'approvePlan' });
  await waitFor(() => expect(button).toBeEnabled());
  return button;
}

// User request, 2026-12-09: the banner button approves at once, with no dialog.
describe('WorkflowViewer — the banner button approves the plan itself', () => {
  const arm = (response: { ok: boolean; body: unknown }, schemaPaths: string[] = []) => {
    const fetchMock = stubApprovalFetch(response, schemaPaths);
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
    fireEvent.click(await readyApproveButton());
    await waitFor(() => expect(h.onStatusChange).toHaveBeenCalledWith('plan_approved'));
    const [url, init] = h.fetchMock.mock.calls.find(([u]) =>
      u.endsWith('/approve-plan'),
    ) as unknown as [string, { body: string }];
    expect(url).toBe('http://test:3001/workflow/tasks/1889/approve-plan');
    expect(JSON.parse(init.body)).toEqual({ approved: true });
    expect(h.onPlanApprovalRequest).not.toHaveBeenCalled();
    expect(screen.queryByText('reviewAndApprove')).toBeNull();
  });

  it('shows why the approval was refused and leaves the status alone', async () => {
    const h = arm({ ok: false, body: { error: '計画が広がっています' } });
    fireEvent.click(await readyApproveButton());
    expect(await screen.findByRole('alert')).toHaveTextContent('計画が広がっています');
    expect(h.onStatusChange).not.toHaveBeenCalled();
  });

  it('対象がある計画は承認画面を開き、承認を送らない', async () => {
    const h = arm({ ok: true, body: { success: true } }, [
      'rapitas-backend/prisma/schema/a.prisma',
    ]);
    fireEvent.click(await screen.findByRole('button', { name: 'openApprovalDialog' }));
    expect(h.onPlanApprovalRequest).toHaveBeenCalledTimes(1);
    expect(h.fetchMock.mock.calls.some(([u]) => u.endsWith('/approve-plan'))).toBe(false);
  });
});

describe('WorkflowViewer — the plan is revised without a new timestamp', () => {
  it('reads the targets again through the banner', async () => {
    const fetchMock = stubApprovalFetch({ ok: true, body: { success: true } });
    armHook('plan_created');
    const view = render(<WorkflowViewer taskId={1889} onPlanApprovalRequest={vi.fn()} />);
    await readyApproveButton();

    armHook('plan_created', { ...PLAN, content: '# 改訂した計画' });
    view.rerender(<WorkflowViewer taskId={1889} onPlanApprovalRequest={vi.fn()} />);

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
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
      stubApprovalFetch({ ok: true, body: { success: true } });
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
