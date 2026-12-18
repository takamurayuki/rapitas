/**
 * TaskWorkflowSection — sibling key ユニットテスト
 *
 * The header row resets two per-task widgets with a key. Both used the bare task
 * id, so React warned "two children with the same key" on every task detail page.
 */
import { render, screen, waitFor } from '@testing-library/react';
import TaskWorkflowSection from '../TaskWorkflowSection';
import type { Task } from '@/types';

vi.mock('next-intl', () => ({
  useTranslations: () => (key: string) => key,
}));

vi.mock('@/utils/api', () => ({
  API_BASE_URL: 'http://test:3001',
}));

vi.mock('@/components/workflow/WorkflowViewer', () => ({
  default: () => <div data-testid="workflow-viewer" />,
}));

describe('TaskWorkflowSection sibling keys', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('renders the header row without a duplicate React key', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve({ ok: true, json: () => Promise.resolve({}) })),
    );
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

    render(
      <TaskWorkflowSection
        task={{ id: 1995, title: 'Task', status: 'todo', workflowStatus: 'draft' } as Task}
        taskId={1995}
        currentWorkflowStatus="draft"
        setCurrentWorkflowStatus={vi.fn()}
        isWorkflowLoading={false}
        workflowError={null}
        onPlanApprovalRequest={vi.fn()}
        setTask={vi.fn()}
      />,
    );

    // Proves the header row actually rendered, so a silent console is not just "nothing mounted".
    await waitFor(() => expect(screen.getByTestId('workflow-viewer')).toBeInTheDocument());
    const duplicateKeyWarnings = consoleError.mock.calls.filter(([message]) =>
      String(message).includes('two children with the same key'),
    );
    expect(duplicateKeyWarnings).toEqual([]);
  });
});
