/**
 * AutoRunProgressStrip.awaiting-approval.test
 *
 * Tasks waiting for a plan approval show as 「承認待ち」 links, also while auto-run is idle,
 * and the list reaches the strip through HomeToolbar (task 1738).
 */
import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';

vi.mock('next-intl', () => ({
  useTranslations: (namespace?: string) => (key: string, params?: Record<string, unknown>) =>
    `${namespace}.${key}${params ? JSON.stringify(params) : ''}`,
}));
vi.mock('lucide-react', async (importOriginal) => {
  const { buildLucideMock } = await import('@/__tests__/helpers/lucide-react-mock');
  return buildLucideMock(importOriginal);
});
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('@/components/widgets/TodayTaskProgressBar', () => ({ default: () => null }));
vi.mock('../AutoExecutionMode', () => ({ AutoExecutionMode: () => null }));
const autoRunState = vi.hoisted(() => ({ data: null as unknown }));
vi.mock('@/hooks/workflow/useThemeAutoRun', () => ({
  useThemeAutoRun: () => ({ data: autoRunState.data }),
}));
vi.mock('@/stores/execution-state-store', () => ({
  useExecutionStateStore: (sel: (s: { isTaskExecuting: () => boolean }) => unknown) =>
    sel({ isTaskExecuting: () => false }),
}));

const { AutoRunProgressStrip } = await import('../AutoRunProgressStrip');
const { HomeToolbar } = await import('../HomeToolbar');

const entry = (taskId: number, cause = 'manual_approval', detail: string | null = null) => ({
  taskId,
  title: `task ${taskId}`,
  cause,
  detail,
  since: '2026-12-03T00:00:00.000Z',
});

const head = { id: 1, title: 'head', status: 'in-progress', workflowStatus: 'plan_created' };

const strip = (
  status: 'running' | 'idle',
  awaitingApproval: ReturnType<typeof entry>[],
  currentTask: typeof head | null = null,
) =>
  render(
    <AutoRunProgressStrip
      status={status}
      currentTask={currentTask}
      remainingCount={3}
      startedAt={null}
      awaitingApproval={awaitingApproval}
    />,
  );

describe('AutoRunProgressStrip — approval wait', () => {
  it.each(['running', 'idle'] as const)('links the waiting tasks while %s', (status) => {
    strip(status, [entry(7, 'plan_growth_hold')]);

    const band = screen.getByTestId('auto-run-awaiting-approval');
    expect(band.textContent).toContain('autoRun.approvalWait.label');
    expect(screen.getByTestId('Hourglass-icon')).toBeTruthy();
    const link = screen.getByRole('link', { name: '#7 task 7' });
    expect(link.getAttribute('href')).toBe('/tasks/7?showHeader=true');
    expect(link.getAttribute('title')).toBe('task 7 — autoRun.approvalWait.cause.plan_growth_hold');
  });

  it('adds the rejection reason to the hover text', () => {
    strip('idle', [entry(7, 'manual_plan_rejected', 'too wide')]);

    expect(screen.getByRole('link', { name: '#7 task 7' }).getAttribute('title')).toBe(
      'task 7 — autoRun.approvalWait.cause.manual_plan_rejected: too wide',
    );
  });

  it('reads a cause this build does not know as a manual approval', () => {
    strip('idle', [entry(7, 'something_new')]);

    expect(screen.getByRole('link', { name: '#7 task 7' }).getAttribute('title')).toBe(
      'task 7 — autoRun.approvalWait.cause.manual_approval',
    );
  });

  it('shows three ids and folds the rest', () => {
    strip('idle', [entry(7), entry(8), entry(9)]);
    expect(screen.queryByTestId('auto-run-awaiting-approval-more')).toBeNull();
  });

  it('folds the fourth into the ellipsis', () => {
    strip('idle', [entry(7), entry(8), entry(9), entry(10)]);

    expect(screen.queryByRole('link', { name: '#10 task 10' })).toBeNull();
    const more = screen.getByTestId('auto-run-awaiting-approval-more');
    expect(more.getAttribute('title')).toBe('#10 task 10');
    expect(more.getAttribute('aria-label')).toBe('autoRun.approvalWait.more{"count":1}');
  });

  it('draws nothing while idle with no wait', () => {
    expect(strip('idle', []).container.firstChild).toBeNull();
  });

  it('keeps the head task and its phases beside the list', () => {
    strip('running', [entry(7)], head);

    expect(screen.getByRole('link', { name: '#1 head' })).toBeTruthy();
    // The plan phase of the head keeps its own 「承認待ち」 label.
    expect(screen.getByText('autoRun.progress.steps.research')).toBeTruthy();
    expect(screen.getByText('autoRun.awaitingApproval')).toBeTruthy();
    expect(screen.getByTestId('auto-run-awaiting-approval')).toBeTruthy();
  });
});

describe('HomeToolbar — approval wait while idle', () => {
  const renderIdle = (awaitingApproval: unknown) => {
    autoRunState.data = {
      autoRun: { status: 'idle', startedAt: null },
      currentTask: null,
      remainingCount: 0,
      awaitingApproval,
    };
    render(
      <HomeToolbar
        completedTasksCount={0}
        totalTasksCount={0}
        hasVisibleTasks={false}
        isSelectionMode={false}
        selectedTasksSize={0}
        paginatedTasks={[]}
        themeFilter={18}
        defaultThemeId={undefined}
        autoRunTheme={{ id: 18, isDevelopment: true }}
        onBulkUpdateStatus={vi.fn()}
        onBulkDelete={vi.fn()}
        onSelectAll={vi.fn()}
        onToggleSelectionMode={vi.fn()}
      />,
    );
  };

  it('passes the list through to the strip', () => {
    renderIdle([entry(7)]);

    expect(screen.getByTestId('auto-run-awaiting-approval')).toBeTruthy();
    expect(screen.getByRole('link', { name: '#7 task 7' })).toBeTruthy();
  });

  it.each([
    ['empty', []],
    ['absent (older backend)', undefined],
  ])('draws no strip when the list is %s', (_name, list) => {
    renderIdle(list);
    expect(screen.queryByTestId('auto-run-progress-strip')).toBeNull();
  });
});
