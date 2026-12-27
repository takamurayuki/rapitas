/**
 * UsageBudgetClient (trimmed) tests
 *
 * The usage page keeps the daily theme table and the classification rules and no
 * longer shows the advisory budget. Uses the real useUsageBudget hook; only
 * fetch, next-intl, the API base URL and the auth wrapper are replaced. Both
 * production entries are rendered: the usage page and the link on agent metrics.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import ja from '../../../../../messages/ja.json';
import en from '../../../../../messages/en.json';
import AgentMetricsPage from '../../metrics/page';
import UsageBudgetPage from '../page';

const requestedKeys = vi.hoisted(() => new Set<string>());
// NOTE: most tests assert on keys; the wording test switches to the shipped Japanese messages.
const locale = vi.hoisted(() => ({ messages: null as Record<string, unknown> | null }));

const KEPT_KEYS = (
  'title description openFromMetrics loadFailed ' +
  'dailyTitle periodLabel periodDays colDate colTheme colTokens colExecutions colDuration colCost ' +
  'unclassified unknownTheme noUsage costUnavailable costPartial unresolvedNote durationMinutes ' +
  'rulesTitle rulesDescription keyword targetTheme enabled addRule moveUp noRules ruleInvalid ' +
  'selectTheme remove save saving saved saveFailed'
).split(' ');

vi.mock('@/utils/api', () => ({ API_BASE_URL: 'http://api.test' }));
vi.mock('next-intl', () => ({
  useTranslations: (namespace: string) => (key: string) => {
    if (namespace === 'usageBudget') requestedKeys.add(key);
    const section = locale.messages?.[namespace] as Record<string, string> | undefined;
    return section?.[key] ?? `${namespace}.${key}`;
  },
}));
vi.mock('@/contexts/AuthContext', () => ({ requireAuth: <T,>(Page: T) => Page }));

// Everything on the agent-metrics page except its header link is irrelevant here.
const nothing = vi.hoisted(() => () => null);
vi.mock('../../metrics/_hooks/useMetricsData', () => ({
  useMetricsData: () => ({ loading: false, overview: null, error: null, agentMetrics: [] }),
}));
vi.mock('../../metrics/_hooks/useWorkerHealth', () => ({
  useWorkerHealth: () => ({ status: 'ready', data: null }),
}));
vi.mock('../../metrics/_hooks/useWorkerHealthFocus', () => ({
  useWorkerHealthFocus: () => ({ selectedMetric: null, setSelectedMetric: () => {} }),
}));
vi.mock('../../metrics/_components/MetricsOverviewCards', () => ({
  MetricsOverviewCards: nothing,
}));
vi.mock('../../metrics/_components/MetricsFilters', () => ({ MetricsFilters: nothing }));
vi.mock('../../metrics/_components/MetricsCharts', () => ({ MetricsCharts: nothing }));
vi.mock('../../metrics/_components/MetricsTable', () => ({ MetricsTable: nothing }));
vi.mock('../../metrics/_components/RepairConvergenceCard', () => ({
  RepairConvergenceCard: nothing,
}));
vi.mock('../../metrics/_components/UtilizationChartCard', () => ({
  UtilizationChartCard: nothing,
}));
vi.mock('../../metrics/_components/JudgeEvalCard', () => ({ JudgeEvalCard: nothing }));
vi.mock('../../metrics/_components/WorkerHealthCard', () => ({ WorkerHealthCard: nothing }));
vi.mock('@/components/widgets', () => ({
  SelfObservationWidget: nothing,
  CostOptimizationWidget: nothing,
  AgentUsageBreakdownWidget: nothing,
  CliAgentUsageWidget: nothing,
}));
vi.mock('@/feature/intelligence/components/WorkflowLearningPanel', () => ({
  WorkflowLearningPanel: nothing,
}));

const okJson = (body: unknown) => ({ ok: true, json: async () => body }) as Response;

const cell = {
  tokens: 1200,
  executions: 2,
  durationMs: 120_000,
  costUsd: 0,
  costKnownCount: 0,
  executionCount: 2,
};

function routes({ usageFails = false } = {}) {
  return vi.fn((url: string) => {
    if (url.includes('/theme-usage')) {
      if (usageFails) return Promise.resolve({ ok: false, status: 500 } as Response);
      return Promise.resolve(
        okJson({
          success: true,
          data: {
            days: 14,
            usdJpyRate: 150,
            unresolvedCount: 0,
            themes: [{ themeId: 1, themeName: 'Alpha', ...cell }],
            daily: [{ date: '2026-12-25', byTheme: { '1': cell }, total: cell }],
          },
        }),
      );
    }
    // NOTE: kept so the pre-change page renders its budget fields instead of failing to load.
    if (url.includes('/usage-budget/status')) {
      return Promise.resolve(
        okJson({
          success: true,
          data: { configured: false, suggestedShares: [], suggestionReason: null },
        }),
      );
    }
    if (url.includes('/usage-budget/rules')) {
      return Promise.resolve(okJson({ success: true, data: [] }));
    }
    return Promise.resolve(okJson([{ id: 1, name: 'Alpha' }]));
  });
}

let fetchMock: ReturnType<typeof routes>;

beforeEach(() => {
  requestedKeys.clear();
  locale.messages = null;
  fetchMock = routes();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

describe('UsageBudgetClient without the budget', () => {
  it('shows the daily theme table and rules without budget fields', async () => {
    render(<UsageBudgetPage />);
    const row = await screen.findByTestId('usage-row-2026-12-25-1');
    expect(within(row).getByText('Alpha')).toBeInTheDocument();
    expect(screen.getByText('usageBudget.dailyTitle')).toBeInTheDocument();
    expect(screen.getByText('usageBudget.rulesTitle')).toBeInTheDocument();
    expect(screen.queryByText('usageBudget.settingsTitle')).toBeNull();
    expect(screen.queryByText('usageBudget.projectionTitle')).toBeNull();
    expect(screen.queryByText('usageBudget.sharesTitle')).toBeNull();
  });

  it('does not request the budget status', async () => {
    render(<UsageBudgetPage />);
    await screen.findByText('usageBudget.dailyTitle');
    const urls = fetchMock.mock.calls.map(([url]) => String(url));
    expect(urls.filter((url) => url.includes('usage-budget/status'))).toEqual([]);
  });

  it('shows the load error when theme usage fails', async () => {
    fetchMock = routes({ usageFails: true });
    vi.stubGlobal('fetch', fetchMock);
    render(<UsageBudgetPage />);
    expect(await screen.findByRole('alert')).toHaveTextContent('usageBudget.loadFailed');
    expect(screen.getByText('usageBudget.rulesTitle')).toBeInTheDocument();
    expect(screen.queryByText('usageBudget.settingsTitle')).toBeNull();
  });

  it('uses the wording of the chosen mock', async () => {
    locale.messages = ja;
    const page = render(<UsageBudgetPage />);
    await screen.findByTestId('usage-row-2026-12-25-1');
    for (const text of [
      'テーマ別の使用量',
      'テーマごとの日々の使用量を確認し、集計の分類の規則を整えます。',
      'テーマごとの日々の使用量',
      '期間',
      '分類の規則',
      '規則は全件を置き換えて保存します。この規則が上の表の集計に使われます。',
      '規則を追加',
      '規則はありません',
    ]) {
      expect(screen.getByText(text)).toBeInTheDocument();
    }
    page.unmount();

    render(<AgentMetricsPage />);
    expect(screen.getByRole('link', { name: 'テーマ別の使用量' })).toHaveAttribute(
      'href',
      '/agents/usage-budget',
    );
  });

  it('defines every requested message key in ja and en', async () => {
    render(<UsageBudgetPage />);
    await screen.findByTestId('usage-row-2026-12-25-1');
    const keys = [...requestedKeys, 'openFromMetrics'];
    expect(keys.filter((key) => !(key in ja.usageBudget))).toEqual([]);
    expect(keys.filter((key) => !(key in en.usageBudget))).toEqual([]);
    // NOTE: exact list, so keys of the removed budget UI cannot linger in either language.
    expect(Object.keys(ja.usageBudget).sort()).toEqual([...KEPT_KEYS].sort());
    expect(Object.keys(en.usageBudget).sort()).toEqual([...KEPT_KEYS].sort());
  });
});
