/**
 * ScreenDesignRuleProposals.test
 *
 * A proposal shows the rule line, the document, the notes and both actions; each
 * action calls its API as a person's operation (task 2283).
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ScreenDesignRuleProposals } from './ScreenDesignRuleProposals';
import SystemPromptsPage from '../page';

vi.mock('next-intl', () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key}:${Object.values(values).join(',')}` : key,
}));
vi.mock('@/utils/api', () => ({ API_BASE_URL: 'http://test:3001' }));
vi.mock('@/components/ui/toast/ToastContainer', () => ({
  useToast: () => ({ showToast: vi.fn() }),
}));
vi.mock('@/components/ui/dialog/ConfirmDialogProvider', () => ({
  useConfirmDialog: () => vi.fn(async () => true),
}));

afterEach(() => {
  vi.unstubAllGlobals();
});

const proposal = (id: number) => ({
  id,
  rule: `決まり-${id}`,
  docPath: 'docs/design/visual.md',
  evidence: [
    {
      id: '1:0',
      taskId: 1,
      taskTitle: 'A',
      text: '右寄せ',
      elements: [{ tag: 'button', text: '保存' }],
    },
    { id: '2:0', taskId: 2, taskTitle: 'B', text: '理由の文', elements: [] },
  ],
});

function stub(proposals: unknown[], postOk = true) {
  const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => ({
    ok: init?.method === 'POST' ? postOk : true,
    json: async () => ({ proposals }),
  }));
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

describe('ScreenDesignRuleProposals', () => {
  it('shows the rule, the document, the notes and both actions in order', async () => {
    stub([proposal(1)]);
    const { container } = render(<ScreenDesignRuleProposals />);
    await waitFor(() => expect(screen.getByText('決まり-1')).toBeInTheDocument());
    const text = container.textContent ?? '';
    const order = [
      'title',
      '決まり-1',
      'docs/design/visual.md',
      'spread:2',
      'task:A',
      'button',
      '右寄せ',
      'pointed:保存',
      'task:B',
      '理由の文',
      'approve',
      'reject',
      'note',
    ].map((part) => text.indexOf(part));
    expect(order.every((at) => at >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it('承認と却下のボタンを右寄せにする', async () => {
    stub([proposal(1)]);
    render(<ScreenDesignRuleProposals />);
    await waitFor(() => expect(screen.getByText('決まり-1')).toBeInTheDocument());
    const approve = screen.getByRole('button', { name: 'approve' });
    const reject = screen.getByRole('button', { name: 'reject' });
    expect(approve.parentElement).toBe(reject.parentElement);
    expect(approve.parentElement).toHaveClass('flex', 'justify-end');
  });

  it('calls the approve and reject APIs as a person', async () => {
    const fetchMock = stub([proposal(1), proposal(2)]);
    render(<ScreenDesignRuleProposals />);
    await waitFor(() => expect(screen.getByText('決まり-1')).toBeInTheDocument());
    fireEvent.click(screen.getAllByText('approve')[0]);
    await waitFor(() => expect(screen.queryByText('決まり-1')).not.toBeInTheDocument());
    fireEvent.click(screen.getByText('reject'));
    await waitFor(() => expect(screen.queryByText('決まり-2')).not.toBeInTheDocument());
    const posts = fetchMock.mock.calls.slice(1);
    expect(posts.map((c) => c[0])).toEqual([
      'http://test:3001/workflow/screen-design-rules/1/approve',
      'http://test:3001/workflow/screen-design-rules/2/reject',
    ]);
    for (const [, init] of posts) {
      expect(init).toEqual({ method: 'POST', headers: { 'X-Rapitas-Source': 'ui' } });
    }
  });

  it('承認と却下が対応するAPIを呼ぶ', async () => {
    // Through the page the notification links to; its other reads are refused here.
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => ({
      ok: url.includes('/workflow/screen-design-rules') || init?.method === 'POST',
      json: async () => ({ proposals: [proposal(1), proposal(2)] }),
    }));
    vi.stubGlobal('fetch', fetchMock);
    render(<SystemPromptsPage />);
    await waitFor(() => expect(screen.getByText('決まり-1')).toBeInTheDocument());
    fireEvent.click(screen.getAllByText('approve')[0]);
    await waitFor(() => expect(screen.queryByText('決まり-1')).not.toBeInTheDocument());
    fireEvent.click(screen.getByText('reject'));
    await waitFor(() => expect(screen.queryByText('決まり-2')).not.toBeInTheDocument());
    expect(fetchMock.mock.calls.map((c) => c[0])).toEqual(
      expect.arrayContaining([
        'http://test:3001/workflow/screen-design-rules/1/approve',
        'http://test:3001/workflow/screen-design-rules/2/reject',
      ]),
    );
  });

  it('keeps the card and says so when the answer is refused', async () => {
    stub([proposal(1)], false);
    render(<ScreenDesignRuleProposals />);
    await waitFor(() => expect(screen.getByText('決まり-1')).toBeInTheDocument());
    fireEvent.click(screen.getByText('approve'));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('failed'));
    expect(screen.getByText('決まり-1')).toBeInTheDocument();
  });

  it('shows nothing without proposals or when the read fails', async () => {
    const empty = stub([]);
    const first = render(<ScreenDesignRuleProposals />);
    await waitFor(() => expect(empty).toHaveBeenCalled());
    expect(first.container).toBeEmptyDOMElement();
    const failing = vi.fn(async () => {
      throw new Error('down');
    });
    vi.stubGlobal('fetch', failing);
    const second = render(<ScreenDesignRuleProposals />);
    await waitFor(() => expect(failing).toHaveBeenCalled());
    expect(second.container).toBeEmptyDOMElement();
  });
});
