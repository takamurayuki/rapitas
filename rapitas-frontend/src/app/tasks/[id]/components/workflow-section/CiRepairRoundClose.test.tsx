/**
 * CiRepairRoundClose — shows the close control only for an open, acceptable round,
 * posts the reason as a person, and shows the outcome.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import CiRepairRoundClose from './CiRepairRoundClose';
import CiRepairRoundPanel from './CiRepairRoundPanel';

vi.mock('next-intl', () => ({
  useTranslations: () => (key: string, v?: Record<string, unknown>) =>
    v ? `${key}|${JSON.stringify(v)}` : key,
}));
vi.mock('@/utils/api', () => ({ API_BASE_URL: 'http://test:3001' }));
// Not mocking CiStatusBadge on purpose: if it came back, its real request would be counted.
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));

const mockFetch = vi.fn();
const OPEN = [
  {
    id: 1,
    cause: 'ci_repair',
    createdAt: '2026-12-08T01:00:00.000Z',
    metadata: { failedChecks: ['Docs Style', 'Lint'] },
  },
];
const CLOSED = [
  ...OPEN,
  { id: 2, cause: 'verify_awaiting_required_merge', createdAt: '2026-12-08T02:00:00.000Z' },
];
const json = (body: unknown, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  json: () => Promise.resolve(body),
});

let transitions: unknown[] = OPEN;
let closeReply: () => Promise<unknown> = () =>
  Promise.resolve(json({ success: true, workflowStatus: 'verify_done' }));

beforeEach(() => {
  transitions = OPEN;
  closeReply = () => Promise.resolve(json({ success: true, workflowStatus: 'verify_done' }));
  mockFetch.mockReset();
  mockFetch.mockImplementation((url: string, init?: RequestInit) => {
    if (url.endsWith('/transitions')) return Promise.resolve(json({ success: true, transitions }));
    if (url.endsWith('/ci-repair-round/close') && init?.method === 'POST') return closeReply();
    return Promise.resolve(json({}, 404));
  });
  vi.stubGlobal('fetch', mockFetch);
});
afterEach(() => vi.unstubAllGlobals());

const postCalls = () =>
  mockFetch.mock.calls.filter(([u, i]) => String(u).endsWith('/close') && i?.method === 'POST');

function renderIt(over: Partial<React.ComponentProps<typeof CiRepairRoundClose>> = {}) {
  return render(
    <CiRepairRoundClose
      taskId={1799}
      status="in_progress"
      workflowStatus="verify_done"
      {...over}
    />,
  );
}

async function openDialog() {
  fireEvent.click(await screen.findByRole('button', { name: 'cta' }));
}
const reasonBox = () => screen.getByLabelText('reason') as HTMLTextAreaElement;
const submitBtn = () => screen.getByRole('button', { name: 'submit' });

describe('CiRepairRoundClose: derives open round from fetched transitions', () => {
  it('shows only the control for an open round; the failed checks are in its tooltip and dialog', async () => {
    const { container } = renderIt();
    const cta = await screen.findByRole('button', { name: 'cta' });
    // Nothing but the button: no card, list or heading under the card title.
    expect(container.children).toHaveLength(1);
    expect(container.firstElementChild).toBe(cta);
    expect(screen.queryByText('Docs Style')).toBeNull();
    expect(cta.getAttribute('title')).toBe('heading\nfailedChecks: Docs Style, Lint');
    await openDialog();
    expect(screen.getByText('Docs Style')).toBeTruthy();
    expect(screen.getByText('Lint')).toBeTruthy();
  });

  it('shows control only for closable statuses', async () => {
    for (const status of ['in-progress', 'in_progress', 'blocked']) {
      const { unmount } = renderIt({ status });
      expect(await screen.findByRole('button', { name: 'cta' })).toBeTruthy();
      unmount();
    }
    mockFetch.mockClear();
    const { container } = renderIt({ status: 'done' });
    await act(async () => {});
    expect(container.innerHTML).toBe('');
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('hides control when workflow is completed', async () => {
    const { container } = renderIt({ workflowStatus: 'completed' });
    await act(async () => {});
    expect(container.innerHTML).toBe('');
  });

  it('shows nothing when the round is closed', async () => {
    transitions = CLOSED;
    const { container } = renderIt();
    await waitFor(() => expect(mockFetch).toHaveBeenCalled());
    await act(async () => {});
    expect(container.innerHTML).toBe('');
  });

  it('falls back when failedChecks is malformed', async () => {
    transitions = [{ id: 1, cause: 'ci_repair', createdAt: '2026-12-08T01:00:00.000Z' }];
    renderIt();
    const cta = await screen.findByRole('button', { name: 'cta' });
    expect(cta.getAttribute('title')).toBe('heading\nfailedChecks: failedUnknown');
    await openDialog();
    expect(screen.getByText('failedUnknown')).toBeTruthy();
  });

  it('shows the three waits: parked, stale and publish failed', async () => {
    transitions = [
      ...OPEN,
      { id: 3, cause: 'ci_repair_stale_head_changed', createdAt: '2026-12-08T01:30:00.000Z' },
      {
        id: 4,
        cause: 'ci_repair_publish_failed',
        createdAt: '2026-12-08T01:31:00.000Z',
        metadata: { outcome: 'merge_conflict' },
      },
    ];
    renderIt({ hold: { repairTaskId: 1850 } });
    await openDialog();
    expect(await screen.findByText('waitParked|{"taskId":1850}')).toBeTruthy();
    expect(screen.getByText('waitStaleHeadChanged')).toBeTruthy();
    expect(screen.getByText('waitPublishFailedWith|{"outcome":"merge_conflict"}')).toBeTruthy();
  });

  it('ignores stale transitions responses', async () => {
    let releaseFirst: (v: unknown) => void = () => {};
    let calls = 0;
    mockFetch.mockImplementation((url: string, init?: RequestInit) => {
      if (url.endsWith('/transitions')) {
        calls += 1;
        if (calls === 1) return new Promise((r) => (releaseFirst = r)); // slow, old answer
        return Promise.resolve(json({ success: true, transitions: CLOSED }));
      }
      if (init?.method === 'POST') return Promise.resolve(json({ success: true }));
      return Promise.resolve(json({}, 404));
    });
    const { rerender } = renderIt();
    // The status leaves and re-enters the closable set, so a second load answers "closed" first.
    rerender(<CiRepairRoundClose taskId={1799} status="done" workflowStatus="verify_done" />);
    rerender(<CiRepairRoundClose taskId={1799} status="blocked" workflowStatus="verify_done" />);
    await waitFor(() => expect(calls).toBe(2));
    await act(async () => {
      releaseFirst(json({ success: true, transitions: OPEN })); // late "open" answer
    });
    expect(screen.queryByRole('button', { name: 'cta' })).toBeNull();
  });
});

describe('CiRepairRoundClose: posts reason with X-Rapitas-Source ui', () => {
  it('does not post when reason is blank', async () => {
    renderIt();
    await openDialog();
    expect((submitBtn() as HTMLButtonElement).disabled).toBe(true);
    for (const blank of ['', '   ', '　　']) {
      fireEvent.change(reasonBox(), { target: { value: blank } });
      fireEvent.click(submitBtn());
      expect((submitBtn() as HTMLButtonElement).disabled).toBe(true);
    }
    expect(postCalls()).toHaveLength(0);
  });

  it('limits reason to 500 characters by typing and pasting', async () => {
    renderIt();
    await openDialog();
    expect(reasonBox().maxLength).toBe(500);
    fireEvent.change(reasonBox(), { target: { value: 'a'.repeat(500) } });
    expect(reasonBox().value).toHaveLength(500);
    fireEvent.change(reasonBox(), { target: { value: 'b'.repeat(501) } });
    expect(reasonBox().value).toBe('b'.repeat(500));
    await act(async () => {
      fireEvent.click(submitBtn());
    });
    expect(JSON.parse(postCalls()[0][1].body).reason).toHaveLength(500);
  });

  it('posts the trimmed reason as a person and shows the merge-wait notice', async () => {
    const onClosed = vi.fn();
    renderIt({ onClosed });
    await openDialog();
    fireEvent.change(reasonBox(), { target: { value: '  文書の1語を直した  ' } });
    await act(async () => {
      fireEvent.click(submitBtn());
    });
    const [url, init] = postCalls()[0];
    expect(url).toBe('http://test:3001/workflow/tasks/1799/ci-repair-round/close');
    expect(init.headers['X-Rapitas-Source']).toBe('ui');
    expect(JSON.parse(init.body)).toEqual({ reason: '文書の1語を直した' });
    expect(await screen.findByText('closedNotice')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'cta' })).toBeNull();
    expect(onClosed).toHaveBeenCalledTimes(1);
  });

  it('keeps the success notice when the refetch fails', async () => {
    renderIt();
    await openDialog();
    fireEvent.change(reasonBox(), { target: { value: 'ok' } });
    mockFetch.mockImplementation((url: string, init?: RequestInit) =>
      init?.method === 'POST'
        ? Promise.resolve(json({ success: true }))
        : Promise.reject(new Error('down')),
    );
    await act(async () => {
      fireEvent.click(submitBtn());
    });
    expect(await screen.findByText('closedNotice')).toBeTruthy();
  });

  it('shows a newly opened round again after the notice for the closed one', async () => {
    const { rerender } = renderIt();
    await openDialog();
    fireEvent.change(reasonBox(), { target: { value: 'ok' } });
    transitions = CLOSED;
    await act(async () => {
      fireEvent.click(submitBtn());
    });
    expect(await screen.findByText('closedNotice')).toBeTruthy();
    // A later round opens (e.g. after another CI failure) and the status prop re-enters the set.
    transitions = [
      ...CLOSED,
      {
        id: 9,
        cause: 'ci_repair',
        createdAt: '2026-12-08T05:00:00.000Z',
        metadata: { failedChecks: ['Again'] },
      },
    ];
    rerender(<CiRepairRoundClose taskId={1799} status="done" workflowStatus="verify_done" />);
    rerender(<CiRepairRoundClose taskId={1799} status="blocked" workflowStatus="verify_done" />);
    expect((await screen.findByRole('button', { name: 'cta' })).getAttribute('title')).toContain(
      'Again',
    );
    expect(screen.queryByText('closedNotice')).toBeNull();
  });

  it('drops whitespace-only check names', async () => {
    transitions = [
      {
        id: 1,
        cause: 'ci_repair',
        createdAt: '2026-12-08T01:00:00.000Z',
        metadata: { failedChecks: ['  ', 'Lint'] },
      },
    ];
    renderIt();
    await openDialog();
    expect(await screen.findByText('Lint')).toBeTruthy();
    expect(screen.getAllByRole('listitem').filter((li) => li.textContent === '  ')).toHaveLength(0);
  });

  it('posts once while submitting', async () => {
    let finish: (v: unknown) => void = () => {};
    closeReply = () => new Promise((r) => (finish = r));
    renderIt();
    await openDialog();
    fireEvent.change(reasonBox(), { target: { value: 'reason' } });
    const button = submitBtn();
    fireEvent.click(button);
    fireEvent.click(button);
    expect(postCalls()).toHaveLength(1);
    await act(async () => finish(json({ success: true })));
  });
});

describe('CiRepairRoundClose: rejection and checks', () => {
  const cases: Array<[number, unknown, string]> = [
    [409, { success: false, error: 'not_in_round' }, 'error.not_in_round'],
    [409, { success: false, error: 'status_ineligible' }, 'error.status_ineligible'],
    [409, { success: false, error: 'task_changed' }, 'error.task_changed'],
    [409, { success: false, error: 'queue_changed' }, 'error.queue_changed'],
    [500, { success: false, error: 'round_unreadable' }, 'error.round_unreadable'],
    [500, { success: false, error: 'write_failed' }, 'error.write_failed'],
    [404, { success: false, error: 'not_found' }, 'error.not_found'],
    [403, { success: false, error: '人間の操作が必要です' }, 'error.forbidden'],
    [400, { success: false, error: '理由を指定してください' }, 'error.invalidReason'],
    [500, { success: false, error: 'something_new' }, 'error.unknown'],
  ];
  it.each(cases)('shows rejection reasons (%s %j)', async (status, body, expected) => {
    closeReply = () => Promise.resolve(json(body, status));
    renderIt();
    await openDialog();
    fireEvent.change(reasonBox(), { target: { value: 'reason' } });
    await act(async () => {
      fireEvent.click(submitBtn());
    });
    expect((await screen.findByRole('alert')).textContent).toBe(expected);
    expect(screen.queryByText('closedNotice')).toBeNull();
    // The dialog stays open and the reason is kept so the person can retry.
    expect(reasonBox().value).toBe('reason');
  });

  // A 2xx alone is no proof the round closed: only `success: true` is.
  const unconfirmed: Array<[string, number, () => Promise<unknown>]> = [
    ['empty object', 200, () => Promise.resolve({})],
    ['null body', 200, () => Promise.resolve(null)],
    ['invalid JSON', 200, () => Promise.reject(new SyntaxError('bad json'))],
    ['no content', 204, () => Promise.reject(new SyntaxError('empty'))],
    ['null success', 200, () => Promise.resolve({ success: null })],
  ];
  it.each(unconfirmed)('does not claim success for %s', async (_name, status, body) => {
    closeReply = () => Promise.resolve({ ok: true, status, json: body });
    const onClosed = vi.fn();
    renderIt({ onClosed });
    await openDialog();
    fireEvent.change(reasonBox(), { target: { value: 'reason' } });
    await act(async () => {
      fireEvent.click(submitBtn());
    });
    expect((await screen.findByRole('alert')).textContent).toBe('error.unknown');
    expect(screen.queryByText('closedNotice')).toBeNull();
    expect(onClosed).not.toHaveBeenCalled();
    expect(reasonBox().value).toBe('reason');
  });

  it('shows a network failure reason', async () => {
    closeReply = () => Promise.reject(new Error('offline'));
    renderIt();
    await openDialog();
    fireEvent.change(reasonBox(), { target: { value: 'reason' } });
    await act(async () => {
      fireEvent.click(submitBtn());
    });
    expect((await screen.findByRole('alert')).textContent).toBe('error.network');
  });

  it('shows the close control without any check-status UI', async () => {
    renderIt();
    await openDialog();
    await act(async () => {});
    for (const key of ['prChecks', 'warnNotGreen', 'warnUnknown']) {
      expect(screen.queryByText(key)).toBeNull();
    }
    expect(submitBtn()).toBeTruthy();
  });
});

describe('CiRepairRoundClose: follows task updates', () => {
  it('refetches when workflowStatus changes under the same status', async () => {
    transitions = CLOSED;
    const { rerender } = renderIt({ workflowStatus: 'verify_done' });
    await waitFor(() => expect(mockFetch).toHaveBeenCalled());
    await act(async () => {});
    expect(screen.queryByRole('button', { name: 'cta' })).toBeNull();
    transitions = [
      ...CLOSED,
      {
        id: 9,
        cause: 'ci_repair',
        createdAt: '2026-12-08T05:00:00.000Z',
        metadata: { failedChecks: ['Again'] },
      },
    ];
    rerender(
      <CiRepairRoundClose taskId={1799} status="in_progress" workflowStatus="plan_approved" />,
    );
    expect(await screen.findByRole('button', { name: 'cta' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'cta' }).getAttribute('title')).toContain('Again');
  });

  it('refetches on a new updatedAt and drops the control once the round was closed elsewhere', async () => {
    const { rerender } = renderIt({ updatedAt: 't1' });
    expect(await screen.findByRole('button', { name: 'cta' })).toBeTruthy();
    transitions = CLOSED;
    rerender(
      <CiRepairRoundClose
        taskId={1799}
        status="in_progress"
        workflowStatus="verify_done"
        updatedAt="t2"
      />,
    );
    await waitFor(() => expect(screen.queryByRole('button', { name: 'cta' })).toBeNull());
  });

  it('retries after the next task update when the first fetch failed', async () => {
    let failFirst = true;
    mockFetch.mockImplementation((url: string) => {
      if (url.endsWith('/transitions')) {
        if (failFirst) {
          failFirst = false;
          return Promise.reject(new Error('down'));
        }
        return Promise.resolve(json({ success: true, transitions: OPEN }));
      }
      return Promise.resolve(json({ status: 'pass' }));
    });
    const { rerender } = renderIt({ updatedAt: 't1' });
    await act(async () => {});
    expect(screen.queryByRole('button', { name: 'cta' })).toBeNull();
    rerender(
      <CiRepairRoundClose
        taskId={1799}
        status="in_progress"
        workflowStatus="verify_done"
        updatedAt="t2"
      />,
    );
    expect(await screen.findByRole('button', { name: 'cta' })).toBeTruthy();
  });

  it('does not refetch while the task state is unchanged', async () => {
    const { rerender } = renderIt({ updatedAt: 't1' });
    await screen.findByRole('button', { name: 'cta' });
    const before = mockFetch.mock.calls.filter(([u]) => String(u).endsWith('/transitions')).length;
    rerender(
      <CiRepairRoundClose
        taskId={1799}
        status="in_progress"
        workflowStatus="verify_done"
        updatedAt="t1"
      />,
    );
    await act(async () => {});
    const after = mockFetch.mock.calls.filter(([u]) => String(u).endsWith('/transitions')).length;
    expect(after).toBe(before);
  });
});

describe('CiRepairRoundClose: asks no check status', () => {
  it('never fetches ci-status across render, remount and closed-to-open', async () => {
    const checkAsks = () => mockFetch.mock.calls.filter(([u]) => String(u).includes('ci-status'));
    const first = renderIt();
    await screen.findByRole('button', { name: 'cta' });
    first.unmount();
    transitions = CLOSED;
    const { rerender } = renderIt();
    await act(async () => {});
    transitions = [...CLOSED, { id: 9, cause: 'ci_repair', createdAt: '2026-12-08T05:00:00.000Z' }];
    rerender(
      <CiRepairRoundClose taskId={1799} status="in_progress" workflowStatus="plan_approved" />,
    );
    await screen.findByRole('button', { name: 'cta' });
    await act(async () => {});
    expect(checkAsks()).toHaveLength(0);
    // One log read per mount plus one for the changed task state, nothing periodic.
    expect(mockFetch.mock.calls.filter(([u]) => String(u).endsWith('/transitions'))).toHaveLength(
      3,
    );
  });
});

describe('CiRepairRoundPanel: renders the close control only', () => {
  // The hold is a pill beside the status (WorkflowHeaderStatus), not a banner next to the control.
  it('renders the close control, whose tooltip names the hold, and no banner', async () => {
    const task = {
      status: 'in_progress',
      workflowStatus: 'verify_done',
      autoRunCiRepairHold: { repairTaskId: 1850 },
    };
    render(<CiRepairRoundPanel taskId={1799} task={task as never} />);
    const cta = await screen.findByRole('button', { name: 'cta' });
    expect(cta.getAttribute('title')).toContain('waitParked|{"taskId":1850}');
    expect(screen.queryByText('ciRepairHold.cardTooltip')).toBeNull();
  });
});
