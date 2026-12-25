/**
 * AgentSupervisionPage.test
 *
 * The page renders unmet reasons and denominators, and never shows "met" when
 * the status could not be loaded.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { UseSupervisionAcceptanceReturn } from '../_hooks/useSupervisionAcceptance';
import ja from '../../../../../messages/ja.json';

vi.mock('next-intl', () => ({
  useTranslations: () => {
    const t = (key: string, values?: Record<string, unknown>) => {
      // The blocking-list chips are checked against the real Japanese copy.
      if (key === 'blockingTasksMore' || key === 'blockingTasksLess') {
        const copy: string | undefined = ja.agents.supervision[key];
        return (copy ?? key).replace('{count}', String(values?.count));
      }
      return values ? `${key}:${JSON.stringify(values)}` : key;
    };
    t.has = (key: string) => key !== 'reasons.unknown_future_code';
    return t;
  },
}));

let hookValue: UseSupervisionAcceptanceReturn;
vi.mock('../_hooks/useSupervisionAcceptance', () => ({
  useSupervisionAcceptance: () => hookValue,
}));

vi.mock('../_hooks/useDelegationSkipReasons', () => ({
  useDelegationSkipReasons: () => ({ skippedByReason: {}, loading: false, error: false }),
}));

import AgentSupervisionPage from '../page';

const STATUS = {
  met: false,
  streakCount: 3,
  streakStartAt: null,
  hoursSinceLastIntervention: 5.5,
  observedGapMinutes: 12,
  reasonCodes: ['snapshot_stale', 'unknown_future_code'],
  blockingTaskIds: [895],
  evalSetVersion: null,
  denominators: { requiredTasks: 10, requiredHours: 24 },
  snapshotAt: null,
  snapshotAgeMinutes: 20,
  heartbeatCount: 5,
  lastHeartbeatAt: null,
  heartbeatAgeSeconds: 30,
};

describe('AgentSupervisionPage', () => {
  it('lists every unmet reason, including codes without a translation', () => {
    hookValue = { status: STATUS, loading: false, error: false };
    render(<AgentSupervisionPage />);
    expect(screen.getByTestId('supervision-verdict').textContent).toBe('notMet');
    const reasons = screen.getByTestId('supervision-reasons').textContent ?? '';
    expect(reasons).toContain('reasons.snapshot_stale');
    expect(reasons).toContain('unknown_future_code');
    expect(screen.getByText('#895')).toBeTruthy();
  });

  it('shows not met with an alert when loading failed, even over a previous met status', () => {
    hookValue = { status: { ...STATUS, met: true, reasonCodes: [] }, loading: false, error: true };
    render(<AgentSupervisionPage />);
    expect(screen.getAllByTestId('supervision-verdict').at(-1)?.textContent).toBe('notMet');
    expect(screen.getByRole('alert').textContent).toBe('loadFailed');
  });

  it('shows landing reasons and the per-class landing counts', () => {
    hookValue = {
      status: {
        ...STATUS,
        reasonCodes: ['landing_evidence_pending', 'unresolved_high_severity_concern'],
        denominators: {
          ...STATUS.denominators,
          landingClassCounts: JSON.stringify({ qualified: 2, landing_pending: 7, subtask: 1 }),
        },
      },
      loading: false,
      error: false,
    };
    render(<AgentSupervisionPage />);
    const reasons = screen.getByTestId('supervision-reasons').textContent ?? '';
    expect(reasons).toContain('reasons.landing_evidence_pending');
    expect(reasons).toContain('reasons.unresolved_high_severity_concern');
    const landing = screen.getByTestId('supervision-landing');
    const rows = Array.from(landing.querySelectorAll('div')).map((d) => d.textContent);
    expect(rows).toContain('landingClasses.qualified2');
    expect(rows).toContain('landingClasses.landing_pending7');
    expect(rows).toContain('landingClasses.manual_merge0');
  });

  it('a snapshot without landing counts shows a placeholder instead of zero counts', () => {
    hookValue = { status: STATUS, loading: false, error: false };
    render(<AgentSupervisionPage />);
    expect(screen.queryByTestId('supervision-landing')).toBeNull();
  });

  it('keeps the skip-reason section when the acceptance status could not be loaded', () => {
    hookValue = { status: null, loading: false, error: true };
    render(<AgentSupervisionPage />);
    const sections = screen.getAllByTestId('delegation-skip-reasons');
    expect(sections.at(-1)?.textContent).toContain('empty');
  });
});

describe('AgentSupervisionPage blocking tasks', () => {
  afterEach(cleanup);

  const ids = (count: number) => Array.from({ length: count }, (_, i) => 1001 + i);
  const load = (count: number) => {
    hookValue = {
      status: { ...STATUS, blockingTaskIds: ids(count) },
      loading: false,
      error: false,
    };
  };
  const shown = () =>
    Array.from(screen.getByTestId('supervision-blocking').querySelectorAll('li')).map(
      (li) => li.textContent,
    );
  const labels = (count: number) => ids(count).map((id) => `#${id}`);

  it('shows the first 10 of 25, opens all 25 and closes back to 10', () => {
    load(25);
    render(<AgentSupervisionPage />);
    expect(shown()).toEqual([...labels(10), '＋15件']);

    const open = screen.getByRole('button', { name: '＋15件' });
    expect(open.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(open);
    expect(shown()).toEqual([...labels(25), '閉じる']);

    const close = screen.getByRole('button', { name: '閉じる' });
    expect(close.getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(close);
    expect(shown()).toEqual([...labels(10), '＋15件']);
  });

  it('gives the expand button an indigo focus-visible ring', () => {
    load(25);
    render(<AgentSupervisionPage />);
    const classes = screen.getByRole('button').className.split(' ');
    expect(classes).toEqual(
      expect.arrayContaining(['focus-visible:ring-2', 'focus-visible:ring-indigo-500']),
    );
  });

  it('shows all of exactly 10 without a button', () => {
    load(10);
    render(<AgentSupervisionPage />);
    expect(shown()).toEqual(labels(10));
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('offers to open the single hidden task of 11', () => {
    load(11);
    render(<AgentSupervisionPage />);
    expect(shown()).toEqual([...labels(10), '＋1件']);
  });

  it('keeps the none placeholder for no blocking tasks', () => {
    load(0);
    render(<AgentSupervisionPage />);
    expect(screen.getByTestId('supervision-blocking').textContent).toBe('blockingTasksnone');
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('stays open when a later poll brings a new list', () => {
    load(25);
    const { rerender } = render(<AgentSupervisionPage />);
    fireEvent.click(screen.getByRole('button'));

    load(26);
    rerender(<AgentSupervisionPage />);
    expect(shown()).toEqual([...labels(26), '閉じる']);
  });
});
