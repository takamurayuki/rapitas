/**
 * ProtectedPrApprovalBanner — the task page shows the protected-path PR approval
 * that used to appear only in ラピ's watch card, and sends the same approval.
 */
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ProtectedPrApprovalBanner from './ProtectedPrApprovalBanner';

vi.mock('next-intl', () => ({ useTranslations: () => (key: string) => key }));
vi.mock('@/utils/api', () => ({ API_BASE_URL: 'http://test:3001' }));

const mockFetch = vi.fn();
const decision = (taskId: number) => ({
  taskId,
  kind: 'protectedPathPr',
  summary: `PR #1971 が保護パスを変更: .github/workflows/tauri-build.yml`,
  recommended: '',
  recommendedReason: '',
  pr: {
    number: 1971,
    repository: 'owner/repo',
    headSha: 'fe93a35',
    protectedFiles: ['.github/workflows/tauri-build.yml'],
    changesRequested: false,
  },
});
const inbox = (items: unknown[]) => ({
  ok: true,
  json: () => Promise.resolve({ success: true, items, counts: {} }),
});

beforeEach(() => {
  mockFetch.mockReset();
  vi.stubGlobal('fetch', mockFetch);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('ProtectedPrApprovalBanner', () => {
  it('shows the approval for this task and sends it from the UI', async () => {
    mockFetch.mockResolvedValueOnce(inbox([decision(7), decision(1792)]));
    render(<ProtectedPrApprovalBanner taskId={1792} />);
    expect(await screen.findByText(/PR #1971 が保護パスを変更/)).toBeTruthy();

    mockFetch.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({}) });
    mockFetch.mockResolvedValueOnce(inbox([]));
    fireEvent.click(screen.getByText('approve'));
    await act(async () => {
      fireEvent.click(screen.getByText('confirm'));
    });

    const [url, init] = mockFetch.mock.calls[1];
    expect(url).toBe('http://test:3001/supervision/decisions/protected-pr/approve');
    expect(init.headers['X-Rapitas-Source']).toBe('ui');
    expect(JSON.parse(init.body)).toEqual({
      taskId: 1792,
      prNumber: 1971,
      repository: 'owner/repo',
      headSha: 'fe93a35',
    });
  });

  it('shows nothing when no PR of this task waits', async () => {
    mockFetch.mockResolvedValueOnce(inbox([decision(7)]));
    const { container } = render(<ProtectedPrApprovalBanner taskId={1792} />);
    await act(async () => {});
    expect(mockFetch).toHaveBeenCalledWith('http://test:3001/supervision/decisions');
    expect(container.textContent).toBe('');
  });

  it('shows nothing when the inbox cannot be read', async () => {
    mockFetch.mockRejectedValueOnce(new Error('down'));
    const { container } = render(<ProtectedPrApprovalBanner taskId={1792} />);
    await act(async () => {});
    expect(container.textContent).toBe('');
  });
});
