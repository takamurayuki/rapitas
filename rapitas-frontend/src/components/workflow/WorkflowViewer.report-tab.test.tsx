/**
 * WorkflowViewer.report-tab.test
 *
 * Task 1868: the `report` of the files response reaches its own tab through the
 * real useWorkflowFiles / useWorkflowViewer, and a task without a report body
 * gets no extra tab. Only the HTTP response is replaced.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup, within } from '@testing-library/react';
import WorkflowViewer from './WorkflowViewer';

vi.mock('next-intl', () => {
  const t = (key: string) => key;
  return { useTranslations: () => t };
});
vi.mock('lucide-react', async (importOriginal) => {
  const { buildLucideMock } = await import('@/__tests__/helpers/lucide-react-mock');
  return buildLucideMock(importOriginal);
});
vi.mock('@/utils/api', () => ({ API_BASE_URL: 'http://test:3001' }));
vi.mock('@/lib/sse/shared-event-source', () => ({
  sharedEventSource: {
    subscribe: () => () => {},
    onConnectionChange: () => () => {},
    isConnected: () => true,
  },
}));
vi.mock('./implementation/useImplementationSummary', () => ({
  useImplementationSummary: () => ({
    summary: null,
    error: false,
    isLoading: false,
    refetch: vi.fn(),
  }),
}));

const absent = (type: string) => ({ type, exists: false });
const saved = (type: string, content: string) => ({ type, exists: true, content });

/** Serve the files endpoint; every other request fails. */
function serveFiles(report: object | undefined, workflowStatus = 'in_progress') {
  const body = {
    research: saved('research', 'research body'),
    question: absent('question'),
    plan: absent('plan'),
    verify: absent('verify'),
    ...(report ? { report } : {}),
    workflowStatus,
  };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) =>
      String(url).endsWith('/files')
        ? { ok: true, json: async () => body }
        : { ok: false, json: async () => ({}) },
    ),
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const tab = (name: string) => screen.queryByRole('button', { name: new RegExp(`^${name}`) });

const isDone = (name: string) => {
  const button = tab(name);
  return !!button && !!within(button).queryByTestId('CheckCircle2-icon');
};

/** Wait until the response is on screen (the research check mark follows it). */
async function renderLoaded(props: Partial<Parameters<typeof WorkflowViewer>[0]> = {}) {
  render(<WorkflowViewer taskId={1} workflowStatus="in_progress" {...props} />);
  await waitFor(() => expect(isDone('researchTab')).toBe(true));
}

describe('WorkflowViewer — report tab', () => {
  it.each(['comprehensive', 'lightweight'] as const)(
    'shows the saved report in its tab (%s)',
    async (workflowMode) => {
      serveFiles(saved('report', '差し戻しの原因は3種類'));
      await renderLoaded({ workflowMode });
      await waitFor(() => expect(tab('reportTab')).not.toBeNull());
      fireEvent.click(tab('reportTab')!);
      expect(await screen.findByText('差し戻しの原因は3種類')).toBeTruthy();
    },
  );

  it('keeps the report tab on a workflow-disabled task', async () => {
    serveFiles(saved('report', 'disabled body'));
    await renderLoaded({ workflowDisabled: true });
    await waitFor(() => expect(tab('reportTab')).not.toBeNull());
  });

  it('puts the report tab between implementation and verification', async () => {
    serveFiles(saved('report', 'body'));
    await renderLoaded();
    await waitFor(() => expect(tab('reportTab')).not.toBeNull());
    const nav = tab('reportTab')!.closest('nav')!;
    const labels = within(nav)
      .getAllByRole('button')
      .map((button) => button.textContent);
    expect(labels).toEqual(['researchTab', 'planTab', 'implementTab', 'reportTab', 'verifyTab']);
  });

  it.each([
    ['no report in the response', undefined],
    ['no saved report', absent('report')],
    ['a blank report', saved('report', '  \n\t ')],
  ])('adds no tab for %s', async (_label, report) => {
    serveFiles(report);
    await renderLoaded();
    await waitFor(() => expect(fetch).toHaveBeenCalled());
    expect(tab('verifyTab')).not.toBeNull();
    expect(tab('reportTab')).toBeNull();
  });

  it('follows a report saved after the first read and keeps it on a failed reload', async () => {
    serveFiles(absent('report'));
    await renderLoaded();
    expect(tab('reportTab')).toBeNull();
    const reload = () => fireEvent.click(screen.getByRole('button', { name: 'tabBar.reload' }));

    serveFiles(saved('report', 'first body'));
    reload();
    await waitFor(() => expect(tab('reportTab')).not.toBeNull());
    fireEvent.click(tab('reportTab')!);
    expect(await screen.findByText('first body')).toBeTruthy();

    // Only the report changed: the unchanged-response shortcut must not drop it.
    serveFiles(saved('report', 'second body'));
    reload();
    expect(await screen.findByText('second body')).toBeTruthy();

    const failing = vi.fn(async () => ({ ok: false, status: 500, json: async () => ({}) }));
    vi.stubGlobal('fetch', failing);
    reload();
    await waitFor(() => expect(failing).toHaveBeenCalled());
    expect(screen.getAllByRole('button', { name: /^reportTab/ })).toHaveLength(1);
    expect(screen.getByText('second body')).toBeTruthy();
  });

  it.each([
    ['in_progress', false],
    ['verify_done', true],
    ['completed', true],
  ])('marks the report done only after verification (%s)', async (status, done) => {
    serveFiles(saved('report', 'body'), status);
    await renderLoaded({ workflowStatus: status as 'in_progress' });
    await waitFor(() => expect(tab('reportTab')).not.toBeNull());
    expect(isDone('reportTab')).toBe(done);
  });
});
