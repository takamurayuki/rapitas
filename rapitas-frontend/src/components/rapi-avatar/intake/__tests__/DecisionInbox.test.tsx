/**
 * DecisionInbox.test
 *
 * Task 1742: a protected-path PR can be approved from the inbox. Rendered
 * through TaskWatch so the re-read that removes the row is the real one. Only
 * HTTP is stubbed; nothing reaches a running backend.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

vi.mock('next-intl', () => ({
  useTranslations: (ns: string) => (key: string, vals?: Record<string, unknown>) =>
    vals ? `${ns}.${key}:${Object.values(vals).join(',')}` : `${ns}.${key}`,
}));

import { TaskWatch } from '../TaskWatch';

const HEAD = 'a'.repeat(40);
const NEXT_HEAD = 'b'.repeat(40);
const item = (headSha: string, changesRequested = false) => ({
  taskId: 41,
  kind: 'protectedPathPr',
  summary: 'PR #9 changes a protected path',
  recommended: '',
  recommendedReason: '',
  pr: {
    number: 9,
    repository: 'o/r',
    headSha,
    protectedFiles: ['.husky/pre-commit', '.github/workflows/ci.yml'],
    changesRequested,
  },
});

interface Sent {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}
let sent: Sent[] = [];
let items: ReturnType<typeof item>[] = [];
/** What the approval POST does: status, reason, and the inbox afterwards. */
let approval: { status: number; reason?: string; after?: ReturnType<typeof item>[] };
let networkDown = false;

beforeEach(() => {
  sent = [];
  items = [item(HEAD)];
  approval = { status: 200, after: [] };
  networkDown = false;
  vi.stubGlobal('fetch', (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    sent.push({
      url,
      method,
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: init?.body ? JSON.parse(init.body as string) : null,
    });
    if (method === 'POST') {
      if (networkDown) return Promise.reject(new Error('offline'));
      if (approval.after) items = approval.after;
      return Promise.resolve({
        ok: approval.status === 200,
        status: approval.status,
        json: () => Promise.resolve({ success: approval.status === 200, reason: approval.reason }),
      } as Response);
    }
    const survey = {
      total: 0,
      categories: [],
      decisions: {
        items,
        counts: {
          protectedPathPr: items.length,
          specDecision: 0,
          securitySpec: 0,
          budgetHalt: 0,
        },
      },
    };
    return Promise.resolve({
      ok: true,
      status: 200,
      json: () => Promise.resolve(survey),
    } as Response);
  });
});

afterEach(() => vi.unstubAllGlobals());

const posts = () => sent.filter((r) => r.method === 'POST');
const open = async () => fireEvent.click(await screen.findByText('rapiDecisionApproval.approve'));
const confirm = () => fireEvent.click(screen.getByText('rapiDecisionApproval.confirm'));

describe('approving a protected-path PR from the inbox', () => {
  it('shows what would be approved before anything is sent', async () => {
    render(<TaskWatch />);
    await open();
    expect(screen.getByText('rapiDecisionApproval.pr:o/r,9')).toBeTruthy();
    expect(screen.getByText(`rapiDecisionApproval.head:${HEAD}`)).toBeTruthy();
    expect(screen.getByText('.husky/pre-commit')).toBeTruthy();
    expect(screen.getByText('.github/workflows/ci.yml')).toBeTruthy();
    expect(posts()).toEqual([]);
  });

  it('cancel sends nothing and returns to the button', async () => {
    render(<TaskWatch />);
    await open();
    fireEvent.click(screen.getByText('rapiDecisionApproval.cancel'));
    expect(screen.getByText('rapiDecisionApproval.approve')).toBeTruthy();
    expect(posts()).toEqual([]);
  });

  it('confirm records it as a UI action and the item leaves the inbox', async () => {
    render(<TaskWatch />);
    await open();
    confirm();
    await screen.findByText('rapiAvatar.watch.decisions.none');
    expect(posts()).toHaveLength(1);
    expect(posts()[0]!.url).toMatch(/\/supervision\/decisions\/protected-pr\/approve$/);
    expect(posts()[0]!.headers['X-Rapitas-Source']).toBe('ui');
    expect(posts()[0]!.body).toEqual({
      taskId: 41,
      prNumber: 9,
      repository: 'o/r',
      headSha: HEAD,
    });
    expect(sent.filter((r) => r.method === 'GET')).toHaveLength(2);
  });

  it('a second click while sending does not send again', async () => {
    approval = { status: 200 };
    render(<TaskWatch />);
    await open();
    const button = screen.getByText('rapiDecisionApproval.confirm');
    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() => expect(sent.filter((r) => r.method === 'GET')).toHaveLength(2));
    expect(posts()).toHaveLength(1);
  });

  it('a refusal keeps the item and says why', async () => {
    approval = { status: 502, reason: 'lookup_failed' };
    render(<TaskWatch />);
    await open();
    confirm();
    await screen.findByText('rapiDecisionApproval.error.lookup_failed');
    expect(screen.getByText('PR #9 changes a protected path')).toBeTruthy();
    expect(screen.getByText('rapiDecisionApproval.confirm')).toBeTruthy();
    expect(sent.filter((r) => r.method === 'GET')).toHaveLength(1);
  });

  it('an unknown reason or a network error is still reported', async () => {
    approval = { status: 500, reason: 'something_new' };
    render(<TaskWatch />);
    await open();
    confirm();
    await screen.findByText('rapiDecisionApproval.error.unknown');
    networkDown = true;
    confirm();
    await waitFor(() => expect(posts()).toHaveLength(2));
    expect(await screen.findByText('rapiDecisionApproval.error.unknown')).toBeTruthy();
    expect(screen.getByText('PR #9 changes a protected path')).toBeTruthy();
  });

  it('a moved head re-reads, closes the old confirmation and says why', async () => {
    approval = { status: 409, reason: 'head_changed', after: [item(NEXT_HEAD)] };
    render(<TaskWatch />);
    await open();
    confirm();
    await screen.findByText('rapiDecisionApproval.error.head_changed');
    await waitFor(() => expect(screen.queryByText('rapiDecisionApproval.confirm')).toBeNull());
    await open();
    expect(screen.getByText(`rapiDecisionApproval.head:${NEXT_HEAD}`)).toBeTruthy();
    // Approving the new head must not leave the old warning behind.
    approval = { status: 200, after: [] };
    confirm();
    await screen.findByText('rapiAvatar.watch.decisions.none');
    expect(screen.queryByText('rapiDecisionApproval.error.head_changed')).toBeNull();
  });

  it('a standing change request offers no approval', async () => {
    items = [item(HEAD, true)];
    render(<TaskWatch />);
    expect(await screen.findByText('rapiDecisionApproval.changesRequested')).toBeTruthy();
    expect(screen.queryByText('rapiDecisionApproval.approve')).toBeNull();
  });
});
