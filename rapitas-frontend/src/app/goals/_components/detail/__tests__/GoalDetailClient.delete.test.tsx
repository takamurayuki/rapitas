/**
 * GoalDetailClient.delete.test
 *
 * Deleting a whole goal from its detail page, through the real component and
 * hook with only the network mocked: the confirmation lists the counts first,
 * cancelling calls nothing, confirming deletes and returns to /goals, and a
 * refusal or failure is shown in the backend's words with the person kept here.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

const push = vi.fn();
const apiFetch = vi.fn();

vi.mock('next-intl', () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key}:${JSON.stringify(values)}` : key,
}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push }) }));
vi.mock('next/link', () => ({
  default: ({ href, children }: { href: string; children: React.ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));
vi.mock('@/components/ui/dialog/ConfirmDialogProvider', () => ({
  useConfirmDialog: () => vi.fn(),
}));
vi.mock('@/lib/api-client', () => ({ apiFetch: (...args: unknown[]) => apiFetch(...args) }));

import GoalDetailClient from '../GoalDetailClient';

const goalDetail = {
  id: 7,
  name: 'ゴールA',
  description: '',
  milestones: [],
  progress: { reached: 0, total: 0, rate: 0 },
};

/** Route the mocked network by URL and method. */
function serve(opts: { preview?: unknown; deleteError?: string; previewError?: boolean } = {}) {
  apiFetch.mockImplementation(async (url: string, init?: { method?: string }) => {
    if (url === '/goals/7/deletion-preview') {
      if (opts.previewError) throw new Error('API Error: 500 - {"error":"読み込めません"}');
      return (
        opts.preview ?? { goalId: 7, name: 'ゴールA', milestones: 3, tasks: 6, protectedCount: 0 }
      );
    }
    if (url === '/goals/7' && init?.method === 'DELETE') {
      if (opts.deleteError) throw new Error(`API Error: 409 - {"error":"${opts.deleteError}"}`);
      return { id: 7 };
    }
    if (url === '/goals/7') return goalDetail;
    if (url === '/goals/7/reschedule') return { draft: null };
    if (url === '/goals/7/study-summary') return { projectId: 7, kinds: [] };
    if (url === '/goals/7/study-config') return { projectId: 7, kinds: [], fields: [] };
    if (url.startsWith('/tasks?projectId=')) return [];
    throw new Error(`unexpected ${url}`);
  });
}

const deleteCalls = () =>
  apiFetch.mock.calls.filter(([url, init]) => url === '/goals/7' && init?.method === 'DELETE');

async function openDialog() {
  render(<GoalDetailClient goalId={7} />);
  fireEvent.click(await screen.findByRole('button', { name: 'deleteGoal.button' }));
  await screen.findByText('deleteGoal.dialogTitle');
}

describe('GoalDetailClient: deleting the goal', () => {
  beforeEach(() => {
    push.mockReset();
    apiFetch.mockReset();
  });

  it('shows counts then navigates to /goals', async () => {
    serve();
    await openDialog();

    expect(screen.getByText('deleteGoal.count:{"count":3}')).toBeInTheDocument();
    expect(screen.getByText('deleteGoal.count:{"count":6}')).toBeInTheDocument();
    expect(deleteCalls()).toHaveLength(0);

    fireEvent.click(screen.getByRole('button', { name: 'deleteGoal.submit' }));
    await waitFor(() => expect(push).toHaveBeenCalledWith('/goals'));
    expect(deleteCalls()).toHaveLength(1);
  });

  it('shows zero counts for a goal with nothing under it and still deletes', async () => {
    serve({ preview: { goalId: 7, name: 'ゴールA', milestones: 0, tasks: 0, protectedCount: 0 } });
    await openDialog();
    expect(screen.getAllByText('deleteGoal.count:{"count":0}')).toHaveLength(2);
    fireEvent.click(screen.getByRole('button', { name: 'deleteGoal.submit' }));
    await waitFor(() => expect(push).toHaveBeenCalledWith('/goals'));
  });

  it('does not call delete when cancelled', async () => {
    serve();
    await openDialog();
    fireEvent.click(screen.getByRole('button', { name: 'deleteGoal.cancel' }));
    await waitFor(() => expect(screen.queryByText('deleteGoal.dialogTitle')).toBeNull());
    expect(deleteCalls()).toHaveLength(0);
    expect(push).not.toHaveBeenCalled();
  });

  it('keeps the delete button off and says why when a protected task is linked', async () => {
    serve({ preview: { goalId: 7, name: 'ゴールA', milestones: 1, tasks: 2, protectedCount: 2 } });
    await openDialog();
    expect(screen.getByRole('button', { name: 'deleteGoal.submit' })).toBeDisabled();
    expect(screen.getByRole('alert')).toHaveTextContent('deleteGoal.protected');
    expect(deleteCalls()).toHaveLength(0);
  });

  it('sends one DELETE for a double click and ignores Escape while it is in flight', async () => {
    serve();
    await openDialog();
    const submit = screen.getByRole('button', { name: 'deleteGoal.submit' });
    fireEvent.click(submit);
    fireEvent.click(submit);
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(push).toHaveBeenCalledWith('/goals'));
    expect(deleteCalls()).toHaveLength(1);
  });

  it('shows the backend reason and stays on the page when the delete fails', async () => {
    serve({ deleteError: '保護されたタスクは削除できません' });
    await openDialog();
    fireEvent.click(screen.getByRole('button', { name: 'deleteGoal.submit' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('保護されたタスクは削除できません');
    expect(push).not.toHaveBeenCalled();
  });

  it('shows why the confirmation could not open when the preview fails', async () => {
    serve({ previewError: true });
    render(<GoalDetailClient goalId={7} />);
    fireEvent.click(await screen.findByRole('button', { name: 'deleteGoal.button' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('読み込めません');
    expect(screen.queryByText('deleteGoal.dialogTitle')).toBeNull();
  });
});
