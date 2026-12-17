/**
 * CiRepairRoundClose entry — the real TaskWorkflowSection (the /tasks/[id] page part)
 * shows the close control for an open, acceptable round and reports a close upward.
 */
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import TaskWorkflowSection from '../TaskWorkflowSection';
import type { Task, WorkflowStatus } from '@/types';
import ja from '../../../../../../messages/ja.json';

// Resolves against the generated ja bundle and throws on a miss, so a wrong namespace fails here.
// The factory imports it itself because vi.mock is hoisted above the file's imports.
vi.mock('next-intl', async () => {
  const messages: unknown = (await import('../../../../../../messages/ja.json')).default;
  return {
    useTranslations: (namespace?: string) => (key: string, values?: Record<string, unknown>) => {
      const path = namespace ? `${namespace}.${key}` : key;
      const message = path
        .split('.')
        .reduce<unknown>(
          (node, part) => (node as Record<string, unknown> | undefined)?.[part],
          messages,
        );
      if (typeof message !== 'string') throw new Error(`Missing ja message: ${path}`);
      return message.replace(/\{(\w+)\}/g, (all, name: string) =>
        values && name in values ? String(values[name]) : all,
      );
    },
  };
});
vi.mock('@/utils/api', () => ({ API_BASE_URL: 'http://test:3001' }));
vi.mock('@/components/workflow/WorkflowViewer', () => ({
  default: () => <div data-testid="workflow-viewer" />,
}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));

const mockFetch = vi.fn();
const json = (body: unknown, status = 200) => ({
  ok: status < 300,
  status,
  json: () => Promise.resolve(body),
});
const OPEN = [
  {
    id: 1,
    cause: 'ci_repair',
    createdAt: '2026-12-08T01:00:00.000Z',
    metadata: { failedChecks: ['Docs Style'] },
  },
];

function renderSection(over: Partial<Task> = {}, onTaskUpdated = vi.fn()) {
  const task = {
    id: 1799,
    title: 'T',
    status: 'in_progress',
    workflowStatus: 'verify_done',
    ...over,
  };
  render(
    <TaskWorkflowSection
      task={task as Task}
      taskId={1799}
      currentWorkflowStatus={task.workflowStatus as WorkflowStatus}
      setCurrentWorkflowStatus={vi.fn()}
      isWorkflowLoading={false}
      workflowError={null}
      onPlanApprovalRequest={vi.fn()}
      setTask={vi.fn()}
      onTaskUpdated={onTaskUpdated}
    />,
  );
  return onTaskUpdated;
}

beforeEach(() => {
  mockFetch.mockReset();
  mockFetch.mockImplementation((url: string, init?: RequestInit) => {
    if (url.endsWith('/transitions')) {
      return Promise.resolve(json({ success: true, transitions: OPEN }));
    }
    if (url.endsWith('/ci-repair-round/close') && init?.method === 'POST') {
      return Promise.resolve(json({ success: true, workflowStatus: 'verify_done' }));
    }
    return Promise.resolve(json({}));
  });
  vi.stubGlobal('fetch', mockFetch);
});
afterEach(() => vi.unstubAllGlobals());

describe('TaskWorkflowSection: close control entry', () => {
  it('renders the close control through CiRepairRoundPanel for an open eligible round', async () => {
    renderSection();
    const cta = await screen.findByRole('button', { name: ja.ciRepairRound.cta });
    // In the header row beside the title, not in a card under it.
    expect(cta.closest('div.border-b')?.querySelector('h3')).toBeTruthy();
    expect(screen.queryByText(ja.ciRepairRound.heading)).toBeNull();
    expect(cta.getAttribute('title')).toContain('Docs Style');
    fireEvent.click(cta);
    expect(screen.getByText(ja.ciRepairRound.failedChecks)).toBeTruthy();
    expect(screen.getByText('Docs Style')).toBeTruthy();
  });

  it('adds no ci-status request of its own to the section', async () => {
    renderSection();
    fireEvent.click(await screen.findByRole('button', { name: ja.ciRepairRound.cta }));
    await act(async () => {});
    expect(mockFetch.mock.calls.filter(([u]) => String(u).includes('ci-status'))).toHaveLength(0);
  });

  it('does not render the control for a completed workflow', async () => {
    renderSection({ workflowStatus: 'completed' });
    await act(async () => {});
    expect(screen.queryByRole('button', { name: ja.ciRepairRound.cta })).toBeNull();
  });

  it('notifies onTaskUpdated after a successful close', async () => {
    const onTaskUpdated = renderSection();
    fireEvent.click(await screen.findByRole('button', { name: ja.ciRepairRound.cta }));
    fireEvent.change(screen.getByLabelText(ja.ciRepairRound.reason), {
      target: { value: 'fixed docs' },
    });
    await act(async () => {
      // The modal's close icon has the same accessible name; only the footer button has this text.
      const dialog = within(screen.getByRole('dialog'));
      fireEvent.click(dialog.getByText(ja.ciRepairRound.submit, { selector: 'button' }));
    });
    expect(onTaskUpdated).toHaveBeenCalledTimes(1);
    expect(await screen.findByText(ja.ciRepairRound.closedNotice)).toBeTruthy();
  });
});

describe('next-intl mock backed by messages/ja.json', () => {
  it('throws for a namespace or key that ja.json does not carry', async () => {
    const { useTranslations: translatorFor } = await import('next-intl');
    const t = translatorFor('ciRepairRound');
    expect(() => translatorFor('common')('heading')).toThrow('Missing ja message: common.heading');
    expect(() => t('error')).toThrow('Missing ja message: ciRepairRound.error');
    expect(t('waitParked', { taskId: 7 })).toContain('#7');
    expect(t('waitParked', { taskId: 7 })).not.toContain('{taskId}');
  });
});

function keysOf(value: unknown, prefix = ''): string[] {
  if (!value || typeof value !== 'object') return [prefix];
  return Object.entries(value).flatMap(([k, v]) => keysOf(v, prefix ? `${prefix}.${k}` : k));
}

describe('ciRepairRound messages', () => {
  it('ja and en share the same keys, and the generated bundles carry them', async () => {
    const ja = (await import('../../../../../../messages/fragments/ja/66-ciRepairRound.json'))
      .default;
    const en = (await import('../../../../../../messages/fragments/en/66-ciRepairRound.json'))
      .default;
    const jaKeys = keysOf(ja.ciRepairRound).sort();
    expect(jaKeys.length).toBeGreaterThan(20);
    expect(keysOf(en.ciRepairRound).sort()).toEqual(jaKeys);
    const bundleJa = (await import('../../../../../../messages/ja.json')).default as Record<
      string,
      unknown
    >;
    const bundleEn = (await import('../../../../../../messages/en.json')).default as Record<
      string,
      unknown
    >;
    expect(bundleJa.ciRepairRound).toEqual(ja.ciRepairRound);
    expect(bundleEn.ciRepairRound).toEqual(en.ciRepairRound);
  });
});
