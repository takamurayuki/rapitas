/**
 * GoalStudyPanel.study-time.test
 *
 * The study time line of the goal page's results panel, with the real Japanese
 * wording and only the network mocked.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import ja from '../../../../../../messages/fragments/ja/60-goals.json';

const apiFetch = vi.fn();

vi.mock('next-intl', () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) => {
    const text = key
      .split('.')
      .reduce<unknown>((node, part) => (node as Record<string, unknown>)?.[part], ja.goals);
    if (typeof text !== 'string') return key;
    return text.replace(/\{(\w+)\}/g, (_, name: string) => String(values?.[name]));
  },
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

import { GoalStudyPanel } from '../GoalStudyPanel';
import GoalDetailClient from '../GoalDetailClient';

const LINE = '直近7日の学習時間 25分（合計 49分）';
const NOTE = 'ゴールのタスクで完了した作業ポモドーロの合計です';

const kind = {
  id: 'k1',
  name: '科目A',
  passingScore: 60,
  maxScore: 100,
  recent: [],
  status: 'none',
  statusText: '',
  weakestField: null,
};

function serve(studyTime?: { last7DaysMinutes: number; totalMinutes: number }) {
  apiFetch.mockImplementation(async (url: string) => {
    if (url === '/goals/7/study-summary') return { projectId: 7, kinds: [kind], studyTime };
    if (url === '/goals/7') {
      return {
        id: 7,
        name: 'ゴールA',
        description: '',
        milestones: [],
        progress: { reached: 0, total: 0, rate: 0 },
      };
    }
    if (url === '/goals/7/reschedule') return { draft: null };
    if (url.startsWith('/tasks?projectId=')) return [];
    throw new Error(`unexpected ${url}`);
  });
}

const twentyFive = { last7DaysMinutes: 25, totalMinutes: 49 };

describe('GoalStudyPanel study time', () => {
  beforeEach(() => {
    apiFetch.mockReset();
  });

  it('shows the last 7 days and the total above the kinds', async () => {
    serve(twentyFive);
    render(<GoalStudyPanel goalId={7} />);
    const line = await screen.findByText(LINE);
    const card = screen.getByRole('article');
    for (const element of [line, screen.getByText(NOTE)]) {
      expect(element.compareDocumentPosition(card)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    }
  });

  it('shows 0 minutes when nothing was studied', async () => {
    serve({ last7DaysMinutes: 0, totalMinutes: 0 });
    render(<GoalStudyPanel goalId={7} />);
    expect(await screen.findByText('直近7日の学習時間 0分（合計 0分）')).toBeInTheDocument();
  });

  it('right-aligns the settings button', async () => {
    serve(twentyFive);
    render(<GoalStudyPanel goalId={7} />);
    await screen.findByText(LINE);
    const button = screen.getByRole('button', { name: ja.goals.study.configure });
    expect(button.parentElement).toHaveClass('justify-end');
  });

  it('ゴール詳細の画面に学習時間が出る', async () => {
    serve(twentyFive);
    render(<GoalDetailClient goalId={7} />);
    expect(await screen.findByText(LINE)).toBeInTheDocument();
  });

  it('studyTime が無い応答では行を出さない', async () => {
    serve(undefined);
    render(<GoalStudyPanel goalId={7} />);
    expect(await screen.findByRole('article')).toBeInTheDocument();
    expect(screen.queryByText(/の学習時間/)).toBeNull();
    expect(screen.queryByText(NOTE)).toBeNull();
  });

  it('読み込みに失敗したら学習時間を出さない', async () => {
    apiFetch.mockRejectedValue(new Error('network down'));
    render(<GoalStudyPanel goalId={7} />);
    expect(await screen.findByRole('alert')).toHaveTextContent(ja.goals.study.loadFailed);
    expect(screen.queryByText(/の学習時間/)).toBeNull();
  });
});
