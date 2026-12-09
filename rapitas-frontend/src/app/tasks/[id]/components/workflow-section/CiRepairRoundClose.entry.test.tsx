/**
 * CiRepairRoundClose entry — the real TaskWorkflowSection (the /tasks/[id] page part)
 * shows the close control for an open, acceptable round and reports a close upward.
 */
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import TaskWorkflowSection from '../TaskWorkflowSection';
import type { Task, WorkflowStatus } from '@/types';

vi.mock('next-intl', () => ({ useTranslations: () => (key: string) => key }));
vi.mock('@/utils/api', () => ({ API_BASE_URL: 'http://test:3001' }));
vi.mock('@/components/workflow/WorkflowViewer', () => ({
  default: () => <div data-testid="workflow-viewer" />,
}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));

const mockFetch = vi.fn();
const json = (body: unknown, status = 200) => ({
  ok: status < 300,
  status,
  json: () => Promise.resolve(body),
});
const OPEN = [
  {
    id: 1,
    cause: 'ci_repair',
    createdAt: '2026-12-08T01:00:00.000Z',
    metadata: { failedChecks: ['Docs Style'] },
  },
];

function renderSection(over: Partial<Task> = {}, onTaskUpdated = vi.fn()) {
  const task = {
    id: 1799,
    title: 'T',
    status: 'in_progress',
    workflowStatus: 'verify_done',
    ...over,
  };
  render(
    <TaskWorkflowSection
      task={task as Task}
      taskId={1799}
      currentWorkflowStatus={task.workflowStatus as WorkflowStatus}
      setCurrentWorkflowStatus={vi.fn()}
      isWorkflowLoading={false}
      workflowError={null}
      onPlanApprovalRequest={vi.fn()}
      setTask={vi.fn()}
      onTaskUpdated={onTaskUpdated}
    />,
  );
  return onTaskUpdated;
}

beforeEach(() => {
  mockFetch.mockReset();
  mockFetch.mockImplementation((url: string, init?: RequestInit) => {
    if (url.endsWith('/transitions')) {
      return Promise.resolve(json({ success: true, transitions: OPEN }));
    }
    if (url.endsWith('/ci-repair-round/close') && init?.method === 'POST') {
      return Promise.resolve(json({ success: true, workflowStatus: 'verify_done' }));
    }
    return Promise.resolve(json({}));
  });
  vi.stubGlobal('fetch', mockFetch);
});
afterEach(() => vi.unstubAllGlobals());

describe('TaskWorkflowSection: close control entry', () => {
  it('renders the close control through CiRepairRoundPanel for an open eligible round', async () => {
    renderSection();
    expect(await screen.findByRole('button', { name: 'cta' })).toBeTruthy();
    expect(screen.getByText('Docs Style')).toBeTruthy();
  });

  it('adds no ci-status request of its own to the section', async () => {
    renderSection();
    fireEvent.click(await screen.findByRole('button', { name: 'cta' }));
    await act(async () => {});
    expect(mockFetch.mock.calls.filter(([u]) => String(u).includes('ci-status'))).toHaveLength(0);
  });

  it('does not render the control for a completed workflow', async () => {
    renderSection({ workflowStatus: 'completed' });
    await act(async () => {});
    expect(screen.queryByRole('button', { name: 'cta' })).toBeNull();
  });

  it('notifies onTaskUpdated after a successful close', async () => {
    const onTaskUpdated = renderSection();
    fireEvent.click(await screen.findByRole('button', { name: 'cta' }));
    fireEvent.change(screen.getByLabelText('reason'), { target: { value: 'fixed docs' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'submit' }));
    });
    expect(onTaskUpdated).toHaveBeenCalledTimes(1);
    expect(await screen.findByText('closedNotice')).toBeTruthy();
  });
});

function keysOf(value: unknown, prefix = ''): string[] {
  if (!value || typeof value !== 'object') return [prefix];
  return Object.entries(value).flatMap(([k, v]) => keysOf(v, prefix ? `${prefix}.${k}` : k));
}

describe('ciRepairRound messages', () => {
  it('ja and en share the same keys, and the generated bundles carry them', async () => {
    const ja = (await import('../../../../../../messages/fragments/ja/66-ciRepairRound.json'))
      .default;
    const en = (await import('../../../../../../messages/fragments/en/66-ciRepairRound.json'))
      .default;
    const jaKeys = keysOf(ja.ciRepairRound).sort();
    expect(jaKeys.length).toBeGreaterThan(20);
    expect(keysOf(en.ciRepairRound).sort()).toEqual(jaKeys);
    const bundleJa = (await import('../../../../../../messages/ja.json')).default as Record<
      string,
      unknown
    >;
    const bundleEn = (await import('../../../../../../messages/en.json')).default as Record<
      string,
      unknown
    >;
    expect(bundleJa.ciRepairRound).toEqual(ja.ciRepairRound);
    expect(bundleEn.ciRepairRound).toEqual(en.ciRepairRound);
  });
});
