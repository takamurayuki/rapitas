/**
 * GoalReschedulePanel.switch.test
 *
 * One mounted panel whose goal id changes: nothing of goal A (draft, error,
 * pending confirmation) may show on or act for goal B.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

const apiFetch = vi.fn();

vi.mock('next-intl', () => ({ useTranslations: () => (key: string) => key }));
vi.mock('@/lib/api-client', () => ({ apiFetch: (...args: unknown[]) => apiFetch(...args) }));

import { GoalReschedulePanel } from '../GoalReschedulePanel';

const A = 7;
const B = 8;
const draftOf = (goalId: number) => ({
  id: goalId * 10,
  overdueCount: 1,
  completedCount: 0,
  endDate: new Date(2026, 11, 18).toISOString(),
  endIsNew: false,
  changes: [
    {
      taskId: goalId,
      title: `task-of-${goalId}`,
      from: new Date(2026, 11, 10).toISOString(),
      to: new Date(2026, 11, 18).toISOString(),
    },
  ],
});
const loadUrl = (goalId: number) => `/goals/${goalId}/reschedule`;
const confirmUrl = (goalId: number) => `${loadUrl(goalId)}/${goalId * 10}/confirm`;
const calls = (url: string) => apiFetch.mock.calls.filter(([u]) => u === url);

function deferred() {
  let resolve!: (value: unknown) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Each URL answers with its override, or with that goal's draft. */
function serve(overrides: Record<string, () => Promise<unknown>> = {}) {
  apiFetch.mockImplementation((url: string) => {
    if (overrides[url]) return overrides[url]();
    if (url === loadUrl(A)) return Promise.resolve({ draft: draftOf(A) });
    if (url === loadUrl(B)) return Promise.resolve({ draft: draftOf(B) });
    return Promise.resolve({ applied: 1 });
  });
}

const failure = () => Promise.reject(new Error('API Error: 409 - {"error":"Aの理由"}'));
const button = () => screen.getByRole('button', { name: 'reschedule.confirm' });
const panel = (goalId: number) => <GoalReschedulePanel goalId={goalId} />;

async function openA() {
  const view = render(panel(A));
  await screen.findByText('task-of-7');
  return view;
}

describe('GoalReschedulePanel: the goal changes', () => {
  beforeEach(() => {
    apiFetch.mockReset();
  });

  it('drops the draft of A while B is still loading', async () => {
    serve({ [loadUrl(B)]: () => deferred().promise });
    const view = await openA();
    view.rerender(panel(B));
    expect(screen.queryByText('task-of-7')).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('drops the draft of A when loading B fails', async () => {
    serve({ [loadUrl(B)]: () => Promise.reject(new Error('down')) });
    const view = await openA();
    view.rerender(panel(B));
    expect(await screen.findByRole('alert')).toHaveTextContent('reschedule.loadFailed');
    expect(screen.queryByText('task-of-7')).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('drops the load error of A once B loads', async () => {
    serve({ [loadUrl(A)]: () => Promise.reject(new Error('down')) });
    const view = render(panel(A));
    await screen.findByRole('alert');
    view.rerender(panel(B));
    await screen.findByText('task-of-8');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('drops the refusal of A on the draft of B', async () => {
    serve({ [confirmUrl(A)]: failure });
    const view = await openA();
    fireEvent.click(button());
    await screen.findByRole('alert');
    view.rerender(panel(B));
    await screen.findByText('task-of-8');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('keeps the draft of B when the confirmation of A succeeds late', async () => {
    const pending = deferred();
    serve({ [confirmUrl(A)]: () => pending.promise });
    const view = await openA();
    fireEvent.click(button());
    view.rerender(panel(B));
    await screen.findByText('task-of-8');
    await act(async () => pending.resolve({ applied: 1 }));
    expect(screen.getByText('task-of-8')).toBeInTheDocument();
    expect(button()).toBeEnabled();
  });

  it('does not show the late failure of A on B', async () => {
    const pending = deferred();
    serve({ [confirmUrl(A)]: () => pending.promise });
    const view = await openA();
    fireEvent.click(button());
    view.rerender(panel(B));
    await screen.findByText('task-of-8');
    await act(async () => pending.reject(new Error('API Error: 409 - {"error":"Aの理由"}')));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByText('task-of-8')).toBeInTheDocument();
  });

  it('can confirm B while the confirmation of A is still pending', async () => {
    serve({ [confirmUrl(A)]: () => deferred().promise });
    const view = await openA();
    fireEvent.click(button());
    view.rerender(panel(B));
    await screen.findByText('task-of-8');
    expect(button()).toBeEnabled();
    fireEvent.click(button());
    await waitFor(() => expect(calls(confirmUrl(B))).toHaveLength(1));
  });
});
