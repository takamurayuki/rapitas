/**
 * TaskWorkflowSection — critic-rejection banner ユニットテスト
 *
 * The phase-critic rejection notice is one slim line (2026-12-03): the title and
 * a spinner stay, the yellow block with the reasons and severity is gone because
 * 品質ゲートの指摘履歴 already lists every rejection with its reasons.
 */
import { render, screen, waitFor } from '@testing-library/react';
import TaskWorkflowSection from '../TaskWorkflowSection';
import type { Task, WorkflowStatus } from '@/types';

const mockT = (key: string, values?: Record<string, string | number>) => {
  // Minimal interpolation support for {phase} used by criticRejection.title.
  if (key === 'taskWorkflowSection.criticRejection.title' && values?.phase) {
    return `The ${values.phase} was rejected by the quality critic and is being regenerated.`;
  }
  if (key === 'taskWorkflowSection.criticRejection.phase.research') return 'research (research.md)';
  if (key === 'taskWorkflowSection.criticRejection.phase.plan') return 'plan (plan.md)';
  if (key === 'taskWorkflowSection.criticRejection.severity.high') return 'High';
  if (key === 'taskWorkflowSection.criticRejection.severity.medium') return 'Medium';
  if (key === 'taskWorkflowSection.criticRejection.severity.low') return 'Low';
  if (key === 'taskWorkflowSection.criticRejection.reasonsCount' && values?.count) {
    return `${values.count} issue(s)`;
  }
  return key;
};
vi.mock('next-intl', () => ({
  useTranslations: () => mockT,
}));

vi.mock('@/utils/api', () => ({
  API_BASE_URL: 'http://test:3001',
}));

vi.mock('@/components/workflow/WorkflowViewer', () => ({
  default: () => <div data-testid="workflow-viewer" />,
}));

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: 1,
    title: 'Task',
    status: 'in-progress',
    workflowStatus: 'draft',
    ...overrides,
  } as Task;
}

const mockFetch = vi.fn();

describe('TaskWorkflowSection critic-rejection notice', () => {
  beforeEach(() => {
    mockFetch.mockReset();
    vi.stubGlobal('fetch', mockFetch);
    mockFetch.mockImplementation((url: string) => {
      if (url.includes('/settings')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
      }
      if (url.includes('/transitions')) {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ success: true, transitions: [] }),
        });
      }
      return Promise.resolve({ ok: false, json: () => Promise.resolve({}) });
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // 2026-12-03 (asked): keep 「…の内容が品質チェックで却下されました。再生成中です。」 and its
  // animation, drop the yellow block, the reasons and the severity chips.
  it.each([
    ['research_critic_failed', 'draft', 'research (research.md)'],
    ['plan_critic_failed', 'research_done', 'plan (plan.md)'],
  ])('shows only the slim notice after a %s bounce', async (cause, status, phase) => {
    mockFetch.mockImplementation((url: string) => {
      if (url.includes('/transitions')) {
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve({
              success: true,
              transitions: [
                {
                  cause,
                  toStatus: status,
                  metadata: { reasons: ['要件Xへの言及が不足しています'], severity: 92 },
                },
              ],
            }),
        });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
    });

    render(
      <TaskWorkflowSection
        task={makeTask({ workflowStatus: status as Task['workflowStatus'] })}
        taskId={1}
        currentWorkflowStatus={status as WorkflowStatus}
        setCurrentWorkflowStatus={vi.fn()}
        isWorkflowLoading={false}
        workflowError={null}
        onPlanApprovalRequest={vi.fn()}
        setTask={vi.fn()}
      />,
    );

    // Wait until the rejection was fetched, so the absence below is not just "not loaded yet".
    await waitFor(() =>
      expect(mockFetch.mock.calls.some(([u]) => String(u).includes('/transitions'))).toBe(true),
    );
    await waitFor(() => expect(screen.getByTestId('workflow-viewer')).toBeInTheDocument());
    const notice = await screen.findByTestId('critic-rejection-notice');
    expect(notice.textContent).toContain(
      `The ${phase} was rejected by the quality critic and is being regenerated.`,
    );
    // The animation stays: the shared Spinner (role=status) sits in the notice.
    expect(notice.querySelector('[role="status"]')).not.toBeNull();
    // No yellow block.
    expect(notice.className).not.toMatch(/bg-amber|border-amber|rounded-lg/);
    expect(screen.queryByText('要件Xへの言及が不足しています')).not.toBeInTheDocument();
    expect(screen.queryByText(/^(High|Medium|Low)/)).not.toBeInTheDocument();
  });
});
