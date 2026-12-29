/**
 * GoalReschedulePanel.test
 *
 * The reschedule draft on the goal page with only the network mocked: the old
 * and new due dates are shown, confirming calls the confirm endpoint once, and
 * a refusal or load failure is shown.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

const apiFetch = vi.fn();

vi.mock('next-intl', () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key}:${JSON.stringify(values)}` : key,
}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('next/link', () => ({
  default: ({ href, children }: { href: string; children: React.ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));
vi.mock('@/components/ui/dialog/ConfirmDialogProvider', () => ({
  useConfirmDialog: () => vi.fn(),
}));
vi.mock('@/lib/api-client', () => ({ apiFetch: (...args: unknown[]) => apiFetch(...args) }));

import { GoalReschedulePanel } from '../GoalReschedulePanel';
import GoalDetailClient from '../GoalDetailClient';

const from = new Date(2026, 11, 10).toISOString();
const to = new Date(2026, 11, 18).toISOString();
const draft = {
  id: 42,
  overdueCount: 2,
  completedCount: 1,
  endDate: to,
  endIsNew: false,
  changes: [{ taskId: 5, title: '過去問', from, to }],
};
const shown = (iso: string) => new Date(iso).toLocaleDateString();
const CONFIRM = '/goals/7/reschedule/42/confirm';
const confirmCalls = () => apiFetch.mock.calls.filter(([url]) => url === CONFIRM);

function serve(opts: { draft?: unknown; refuse?: string; loadFails?: boolean } = {}) {
  apiFetch.mockImplementation(async (url: string) => {
    if (url === '/goals/7/reschedule') {
      if (opts.loadFails) throw new Error('network down');
      return { draft: opts.draft === undefined ? draft : opts.draft };
    }
    if (url === CONFIRM) {
      if (opts.refuse) throw new Error(`API Error: 409 - {"error":"${opts.refuse}"}`);
      return { applied: 1 };
    }
    if (url === '/goals/7') {
      return {
        id: 7,
        name: 'ゴールA',
        description: '',
        milestones: [],
        progress: { reached: 0, total: 0, rate: 0 },
      };
    }
    if (url === '/goals/7/study-summary') return { projectId: 7, kinds: [] };
    if (url === '/goals/7/study-config') return { projectId: 7, kinds: [], fields: [] };
    if (url.startsWith('/tasks?projectId=')) return [];
    throw new Error(`unexpected ${url}`);
  });
}

const submit = () => screen.findByRole('button', { name: 'reschedule.confirm' });

describe('GoalReschedulePanel', () => {
  // Braces matter: a returned mock would be run as the cleanup function.
  beforeEach(() => {
    apiFetch.mockReset();
  });

  it('shows each task with its old and new due date without confirming', async () => {
    serve();
    render(<GoalReschedulePanel goalId={7} />);
    await submit();
    const cells = screen.getAllByRole('cell').map((c) => c.textContent);
    expect(cells).toEqual(['過去問', shown(from), shown(to)]);
    expect(screen.getByText('reschedule.count:{"count":2}')).toBeInTheDocument();
    expect(screen.getByText('reschedule.count:{"count":1}')).toBeInTheDocument();
    expect(screen.getByText(`reschedule.endExisting:{"date":"${shown(to)}"}`)).toBeInTheDocument();
    expect(confirmCalls()).toHaveLength(0);
  });

  it('says the end is new when there was none', async () => {
    serve({ draft: { ...draft, endIsNew: true } });
    render(<GoalReschedulePanel goalId={7} />);
    expect(
      await screen.findByText(`reschedule.endNew:{"date":"${shown(to)}"}`),
    ).toBeInTheDocument();
  });

  it('calls the confirm endpoint once for a double click and then hides', async () => {
    serve();
    render(<GoalReschedulePanel goalId={7} />);
    const button = await submit();
    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() => expect(screen.queryByRole('table')).toBeNull());
    expect(confirmCalls()).toHaveLength(1);
    expect(confirmCalls()[0][1]).toMatchObject({ method: 'POST' });
  });

  it('keeps the draft and shows the backend reason when refused', async () => {
    serve({ refuse: '案の作成後にタスクが変わりました' });
    render(<GoalReschedulePanel goalId={7} />);
    fireEvent.click(await submit());
    expect(await screen.findByRole('alert')).toHaveTextContent('案の作成後にタスクが変わりました');
    expect(screen.getByRole('table')).toBeInTheDocument();
    expect(await submit()).toBeEnabled();
  });

  it('shows nothing when there is no draft', async () => {
    serve({ draft: null });
    const { container } = render(<GoalReschedulePanel goalId={7} />);
    await waitFor(() => expect(apiFetch).toHaveBeenCalled());
    expect(container).toBeEmptyDOMElement();
  });

  it('says so when the draft cannot be read', async () => {
    serve({ loadFails: true });
    render(<GoalReschedulePanel goalId={7} />);
    expect(await screen.findByRole('alert')).toHaveTextContent('reschedule.loadFailed');
  });

  it('ゴール詳細に案が表示される', async () => {
    serve();
    render(<GoalDetailClient goalId={7} />);
    expect(await screen.findByRole('region', { name: 'reschedule.title' })).toBeInTheDocument();
  });
});
