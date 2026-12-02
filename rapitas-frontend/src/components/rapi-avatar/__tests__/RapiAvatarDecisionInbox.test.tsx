/**
 * RapiAvatarDecisionInbox.test
 *
 * Task 1537: asking ラピ 「判断が必要なものは？」 has to end on the decision
 * inbox. Only HTTP is stubbed — her input box, the conversation's routing and
 * the TaskWatch card are the real ones — so the test fails if any hop of
 * utterance → POST /assistant/route → watch → GET /assistant/supervision →
 * card is missing.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';

vi.mock('next-intl', () => ({
  useTranslations: (ns: string) => (key: string, vals?: Record<string, unknown>) =>
    vals ? `${ns}.${key}:${Object.values(vals).join(',')}` : `${ns}.${key}`,
}));
vi.mock('@/hooks/useDarkMode', () => ({ useDarkMode: () => ({ isDarkMode: false }) }));
vi.mock('next/navigation', () => ({
  usePathname: () => '/dashboard',
  useSearchParams: () => new URLSearchParams(''),
}));
vi.mock('../state/useRapiAvatarState', () => ({
  useRapiAvatarState: () => ({ state: 'running', agents: 0 }),
}));
vi.mock('@/components/resumable-executions/useResumableExecutions', () => ({
  useResumableExecutions: () => ({
    executions: [],
    runningCount: 0,
    interruptedCount: 0,
    resumingIds: new Set<number>(),
    dismissingIds: new Set<number>(),
    handleResume: vi.fn(),
    handleResumeAll: vi.fn(),
    handleDismiss: vi.fn(),
    formatTimeAgo: () => '1分前',
  }),
}));
vi.mock('@/components/resumable-executions/ExecutionItem', () => ({
  ExecutionItem: () => null,
}));

import RapiAvatarHost from '../RapiAvatarHost';

const item = (taskId: number, kind: string, summary: string, rec = '', reason = '') => ({
  taskId,
  kind,
  summary,
  recommended: rec,
  recommendedReason: reason,
});
const SUPERVISION = {
  success: true,
  total: 0,
  categories: [],
  decisions: {
    items: [
      item(41, 'protectedPathPr', '.github/workflows/ci.yml'),
      item(42, 'specDecision', 'Q1 ゲートの閾値を変えるか', 'B', '計画の設計判断の通り'),
      item(43, 'securitySpec', '[Security] 認証トークンの保存'),
      item(44, 'budgetHalt', '費用の上限で停止'),
    ],
    counts: { protectedPathPr: 1, specDecision: 1, securitySpec: 1, budgetHalt: 3 },
  },
};

let requests: { url: string; method: string; body?: string }[] = [];

beforeEach(() => {
  requests = [];
  vi.stubGlobal('fetch', (url: string, init?: RequestInit) => {
    requests.push({ url: String(url), method: init?.method ?? 'GET', body: init?.body as string });
    const json = String(url).includes('/assistant/route')
      ? {
          success: true,
          routed: true,
          intent: 'watch',
          reason: '人の判断が必要な項目を尋ねられたため。',
        }
      : String(url).includes('/assistant/supervision')
        ? SUPERVISION
        : {};
    return Promise.resolve({
      ok: true,
      status: 200,
      json: () => Promise.resolve(json),
    } as Response);
  });
});

afterEach(() => vi.unstubAllGlobals());

describe('「判断が必要なものは？」 through the real conversation', () => {
  it('routes the sentence, reads the inbox once, and shows the four kinds on the watch card', async () => {
    render(<RapiAvatarHost />);
    fireEvent.click(document.querySelector('[data-rapi-avatar="true"]') as HTMLElement);
    const box = screen.getByLabelText('rapiAvatar.prompt.label');
    fireEvent.change(box, { target: { value: '判断が必要なものは？' } });
    fireEvent.keyDown(box, { key: 'Enter', shiftKey: false });

    await screen.findByText('rapiAvatar.watch.decisions.title');

    const route = requests.filter((r) => r.url.includes('/assistant/route'));
    expect(route).toHaveLength(1);
    expect(route[0].method).toBe('POST');
    expect(JSON.parse(route[0].body ?? '{}')).toMatchObject({ text: '判断が必要なものは？' });
    expect(requests.filter((r) => r.url.includes('/assistant/supervision'))).toHaveLength(1);

    for (const kind of ['protectedPathPr', 'specDecision', 'securitySpec', 'budgetHalt'])
      expect(screen.getByText(`rapiAvatar.watch.decisions.kind.${kind}`)).toBeTruthy();
    expect(screen.getByTestId('decision-count-budgetHalt').textContent).toBe('3');
    expect(screen.getByText('rapiAvatar.watch.decisions.task:42').getAttribute('href')).toBe(
      '/tasks/42?showHeader=true',
    );
    expect(screen.getByText('rapiAvatar.watch.decisions.recommended:B')).toBeTruthy();

    // Looking is a read: no task, question or PR was asked to change. (The conversation
    // records its own chat space; that is not a change to the work.)
    const writes = requests.filter(
      (r) => r.method !== 'GET' && /\/(tasks|workflow|github|pull-requests)/.test(r.url),
    );
    expect(writes.map((r) => r.method + ' ' + r.url)).toEqual([]);
  });
});
