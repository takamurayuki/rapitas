/**
 * StatusAnswerCard.test (task 1604)
 *
 * The status answer drawn as it came back: each section with its lines, a
 * failed section marked as a failure rather than as "none", and the notes
 * (the bounce definition, the cycle-log caveat). Reads only.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, configure } from '@testing-library/react';

// NOTE: under the self-verification load a single test here took 1.5-3.4 s
// (run 0a5eb001), past testing-library's 1 s default wait, and the file
// failed with no assertion wrong (task 1604, verify R8). The waits only wait
// longer; what they wait for is unchanged.
configure({ asyncUtilTimeout: 5000 });
vi.setConfig({ testTimeout: 20000 });

vi.mock('next-intl', () => ({
  useTranslations: (ns: string) => (key: string) => `${ns}.${key}`,
}));

import { StatusAnswerCard } from '../StatusAnswerCard';

let calls: Array<{ url: string; method: string; body: unknown }> = [];

beforeEach(() => {
  calls = [];
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    calls.push({
      url: String(url),
      method: init?.method ?? 'GET',
      body: JSON.parse(String(init?.body ?? 'null')),
    });
    return {
      ok: true,
      status: 200,
      json: async () => ({
        focus: 'running',
        taskId: null,
        sections: [
          {
            key: 'slots',
            lines: ['テーマ「rapitas」先頭: #1600 枠の手放し（段階: in_progress）'],
            notes: ['サイクルログを読めませんでした（PR との重なりは未確認）'],
          },
          { key: 'awaitingCi', lines: ['取得に失敗しました'], failed: true },
          { key: 'awaitingApproval', lines: ['承認待ちのタスクはありません'] },
          { key: 'agent', lines: ['いま動いている担当はいません'] },
          {
            key: 'bounceRate',
            lines: ['判定: 減っている'],
            notes: ['段階1つあたりの差し戻し数 = …'],
          },
        ],
      }),
    } as Response;
  });
});
afterEach(() => vi.unstubAllGlobals());

describe('StatusAnswerCard', () => {
  it('asks once with the sentence and draws each section with its notes', async () => {
    render(<StatusAnswerCard handedOver="いま何が動いている？" />);
    await waitFor(() => expect(screen.getByText(/#1600/)).toBeTruthy());
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ method: 'POST', body: { text: 'いま何が動いている？' } });
    expect(screen.getByText('rapiSupervisor.status.section.slots')).toBeTruthy();
    expect(screen.getByText(/サイクルログを読めませんでした/)).toBeTruthy();
    expect(screen.getByText(/段階1つあたりの差し戻し数/)).toBeTruthy();
  });

  it('titles the approval-wait section', async () => {
    render(<StatusAnswerCard handedOver="いま何が動いている？" />);
    await waitFor(() =>
      expect(screen.getByText('rapiSupervisor.status.section.awaitingApproval')).toBeTruthy(),
    );
  });

  it('titles the agent-activity section', async () => {
    render(<StatusAnswerCard handedOver="1600 は何してる？" />);
    await waitFor(() =>
      expect(screen.getByText('rapiSupervisor.status.section.agent')).toBeTruthy(),
    );
  });

  it('marks a failed section as a failure', async () => {
    render(<StatusAnswerCard handedOver="いま何が動いている？" />);
    await waitFor(() =>
      expect(document.querySelector('[data-status-section="awaitingCi"]')?.textContent).toContain(
        'rapiSupervisor.status.failed',
      ),
    );
  });

  it('only reads: no other request is made', async () => {
    render(<StatusAnswerCard handedOver="いま何が動いている？" />);
    await waitFor(() => expect(screen.getByText(/#1600/)).toBeTruthy());
    expect(calls.every((c) => c.url.includes('/assistant/status'))).toBe(true);
  });
});
