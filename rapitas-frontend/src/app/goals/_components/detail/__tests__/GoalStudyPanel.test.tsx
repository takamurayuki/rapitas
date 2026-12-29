/**
 * GoalStudyPanel.test
 *
 * The goal page's results panel and settings form through the real components,
 * with only the network mocked.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

const apiFetch = vi.fn();

vi.mock('next-intl', () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key}:${JSON.stringify(values)}` : key,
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

const CONFIG_URL = '/goals/7/study-config';
const SUMMARY_URL = '/goals/7/study-summary';

const config = {
  projectId: 7,
  kinds: [{ id: 'k1', name: '科目A', passingScore: 60, maxScore: 100 }],
  fields: [{ id: 'f1', name: 'ネットワーク' }],
};

const kindSummary = (over: Record<string, unknown> = {}) => ({
  id: 'k1',
  name: '科目A',
  passingScore: 60,
  maxScore: 100,
  recent: [],
  status: 'none',
  statusText: '',
  weakestField: null,
  ...over,
});
const attempt = (id: number, score: number) => ({ id, taskId: 1, score, solvedOn: '2026-12-01' });

interface Options {
  summary?: unknown[];
  stored?: typeof config;
  loadFails?: boolean;
  put?: (body: { kinds: Array<Record<string, unknown>>; fields: unknown[] }) => unknown;
}

function serve(opts: Options = {}) {
  apiFetch.mockImplementation(async (url: string, init?: { method?: string; body?: string }) => {
    if (url === SUMMARY_URL) return { projectId: 7, kinds: opts.summary ?? [kindSummary()] };
    if (url === CONFIG_URL && init?.method === 'PUT') {
      const body = JSON.parse(init.body ?? '{}');
      return opts.put ? opts.put(body) : { projectId: 7, ...body };
    }
    if (url === CONFIG_URL) {
      if (opts.loadFails) throw new Error('network down');
      return opts.stored ?? config;
    }
    if (url === '/goals/7') {
      return {
        id: 7,
        name: 'ゴールA',
        description: '',
        milestones: [
          {
            id: 3,
            name: '節目A',
            status: 'open',
            acceptanceCriteria: ['a'],
            taskDone: 0,
            taskTotal: 0,
          },
        ],
        progress: { reached: 0, total: 1, rate: 0 },
      };
    }
    if (url === '/goals/7/reschedule') return { draft: null };
    if (url.startsWith('/tasks?projectId=')) return [];
    throw new Error(`unexpected ${url}`);
  });
}

const puts = () =>
  apiFetch.mock.calls.filter(([url, init]) => url === CONFIG_URL && init?.method === 'PUT');
const sent = (index: number) => JSON.parse(puts()[index][1].body);
const saveButton = () => screen.getByRole('button', { name: 'study.settings.save' });
const openSettings = async () => {
  fireEvent.click(await screen.findByRole('button', { name: 'study.configure' }));
  await screen.findByDisplayValue('科目A');
};

describe('GoalStudyPanel', () => {
  beforeEach(() => {
    apiFetch.mockReset();
  });

  it('shows the no-result text for a kind without results', async () => {
    serve();
    render(<GoalStudyPanel goalId={7} />);
    expect(await screen.findByText('study.status.none')).toBeInTheDocument();
    expect(screen.getByText('study.nextStep')).toBeInTheDocument();
  });

  it('shows a single passing score with the pass mark', async () => {
    serve({ summary: [kindSummary({ recent: [attempt(1, 72)], status: 'pass' })] });
    render(<GoalStudyPanel goalId={7} />);
    expect(await screen.findByText('study.status.pass')).toBeInTheDocument();
    expect(screen.getByText('72')).toBeInTheDocument();
    expect(screen.getByText('study.recent:{"score":60}')).toBeInTheDocument();
  });

  it('shows the three newest scores the response carries', async () => {
    serve({
      summary: [
        kindSummary({
          recent: [attempt(3, 70), attempt(2, 65), attempt(1, 50)],
          status: 'pass',
          weakestField: { id: 'f1', name: 'ネットワーク', count: 4 },
        }),
      ],
    });
    render(<GoalStudyPanel goalId={7} />);
    expect(await screen.findByText('70 · 65 · 50')).toBeInTheDocument();
    expect(screen.getByText('study.weakest:{"name":"ネットワーク"}')).toBeInTheDocument();
  });

  it('says the latest score is below the pass line', async () => {
    serve({ summary: [kindSummary({ recent: [attempt(1, 40)], status: 'below' })] });
    render(<GoalStudyPanel goalId={7} />);
    expect(await screen.findByText('study.status.below')).toBeInTheDocument();
  });

  it('shows no field line without a weakest field', async () => {
    serve({ summary: [kindSummary({ recent: [attempt(1, 70)], status: 'pass' })] });
    render(<GoalStudyPanel goalId={7} />);
    await screen.findByText('study.status.pass');
    expect(screen.queryByText(/study\.weakest/)).toBeNull();
  });

  it('is drawn on the goal page', async () => {
    serve();
    render(<GoalDetailClient goalId={7} />);
    expect(await screen.findByRole('region', { name: 'study.title' })).toBeInTheDocument();
    expect(await screen.findByText('study.status.none')).toBeInTheDocument();
  });

  it('right-aligns the milestone actions on the goal page', async () => {
    serve();
    render(<GoalDetailClient goalId={7} />);
    const remove = await screen.findByRole('button', { name: 'delete' });
    expect(remove.parentElement).toHaveClass('justify-end');
    expect(remove).not.toHaveClass('ml-auto');
  });

  it('saves the settings from the goal page', async () => {
    serve();
    render(<GoalDetailClient goalId={7} />);
    await openSettings();
    fireEvent.change(screen.getByDisplayValue('科目A'), { target: { value: '科目B' } });
    fireEvent.click(saveButton());
    await waitFor(() => expect(puts()).toHaveLength(1));
    expect(sent(0)).toEqual({
      kinds: [{ id: 'k1', name: '科目B', passingScore: 60, maxScore: 100 }],
      fields: [{ id: 'f1', name: 'ネットワーク' }],
    });
  });

  it('keeps one-line and right-aligned setting buttons', async () => {
    serve();
    render(<GoalStudyPanel goalId={7} />);
    await openSettings();
    expect(screen.getByRole('button', { name: 'study.settings.addField' })).toHaveClass(
      'whitespace-nowrap',
    );
    expect(saveButton().parentElement).toHaveClass('justify-end');
  });

  it('sends the issued ids on the second save', async () => {
    serve({
      put: (body) => ({
        projectId: 7,
        fields: body.fields,
        kinds: body.kinds.map((k) => ({ id: 'k2', ...k })),
      }),
    });
    render(<GoalStudyPanel goalId={7} />);
    await openSettings();
    fireEvent.click(screen.getByRole('button', { name: 'study.settings.addKind' }));
    const last = (label: string) => screen.getAllByLabelText(label).at(-1) as HTMLElement;
    fireEvent.change(last('study.settings.kindName'), { target: { value: '科目B' } });
    fireEvent.change(last('study.settings.passingScore'), { target: { value: '10' } });
    fireEvent.change(last('study.settings.maxScore'), { target: { value: '20' } });
    fireEvent.click(saveButton());
    await waitFor(() => expect(puts()).toHaveLength(1));
    expect(sent(0).kinds[1]).toEqual({ name: '科目B', passingScore: 10, maxScore: 20 });
    await waitFor(() => expect(saveButton()).toBeEnabled());
    fireEvent.click(saveButton());
    await waitFor(() => expect(puts()).toHaveLength(2));
    expect(sent(1).kinds.map((k: { id?: string }) => k.id)).toEqual(['k1', 'k2']);
  });

  it('keeps the remaining ids when an item is removed', async () => {
    serve({
      stored: {
        ...config,
        fields: [...config.fields, { id: 'f2', name: 'データベース' }],
      },
    });
    render(<GoalStudyPanel goalId={7} />);
    await openSettings();
    fireEvent.click(screen.getAllByRole('button', { name: 'study.settings.removeField' })[0]);
    fireEvent.click(saveButton());
    await waitFor(() => expect(puts()).toHaveLength(1));
    expect(sent(0).fields).toEqual([{ id: 'f2', name: 'データベース' }]);
  });

  it('disables save while a required value is blank', async () => {
    serve();
    render(<GoalStudyPanel goalId={7} />);
    await openSettings();
    for (const [label, value] of [
      ['study.settings.kindName', '科目A'],
      ['study.settings.passingScore', '60'],
      ['study.settings.maxScore', '100'],
      ['study.settings.fieldName', 'ネットワーク'],
    ]) {
      fireEvent.change(screen.getByLabelText(label), { target: { value: '' } });
      expect(saveButton()).toBeDisabled();
      fireEvent.change(screen.getByLabelText(label), { target: { value } });
      expect(saveButton()).toBeEnabled();
    }
    expect(puts()).toHaveLength(0);
  });

  it('sends one config save for a double click', async () => {
    serve();
    render(<GoalStudyPanel goalId={7} />);
    await openSettings();
    const button = saveButton();
    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() => expect(button).toBeEnabled());
    expect(puts()).toHaveLength(1);
  });

  it('shows the backend reason when the config is refused', async () => {
    // Names that differ only in width are one name to the server (NFKC).
    serve({
      put: (body) => {
        const names = body.fields.map((f) => (f as { name: string }).name.normalize('NFKC'));
        if (new Set(names).size !== names.length) {
          throw new Error('API Error: 400 - {"error":"同じ名前が重複しています"}');
        }
        return { projectId: 7, ...body };
      },
    });
    render(<GoalStudyPanel goalId={7} />);
    await openSettings();
    for (const [index, name] of ['LAN', 'ＬＡＮ'].entries()) {
      if (index > 0) {
        fireEvent.click(screen.getByRole('button', { name: 'study.settings.addField' }));
      }
      const inputs = screen.getAllByLabelText('study.settings.fieldName');
      fireEvent.change(inputs[index], { target: { value: name } });
    }
    fireEvent.click(saveButton());
    expect(await screen.findByRole('alert')).toHaveTextContent('同じ名前が重複しています');
    expect(screen.getByDisplayValue('科目A')).toBeInTheDocument();
  });

  it('locks every setting while the save is on its way', async () => {
    let release: (value: unknown) => void = () => {};
    serve({ put: () => new Promise((resolve) => (release = resolve)) });
    render(<GoalStudyPanel goalId={7} />);
    await openSettings();
    fireEvent.click(saveButton());
    // An edit made now would be replaced by the response, so none can be made.
    expect(screen.getByLabelText('study.settings.kindName')).toBeDisabled();
    expect(screen.getByLabelText('study.settings.passingScore')).toBeDisabled();
    expect(screen.getByLabelText('study.settings.maxScore')).toBeDisabled();
    expect(screen.getByLabelText('study.settings.fieldName')).toBeDisabled();
    for (const name of ['addKind', 'addField', 'removeKind', 'removeField']) {
      expect(screen.getByRole('button', { name: `study.settings.${name}` })).toBeDisabled();
    }
    await act(async () => release(config));
    expect(screen.getByLabelText('study.settings.kindName')).toBeEnabled();
  });

  it('keeps save off while a queued config waits to be sent', async () => {
    serve({ put: () => ({ queued: true }) });
    render(<GoalStudyPanel goalId={7} />);
    await openSettings();
    fireEvent.click(saveButton());
    expect(await screen.findByText('study.queued.title')).toBeInTheDocument();
    expect(saveButton()).toBeDisabled();
    expect(screen.getByDisplayValue('科目A')).toBeInTheDocument();
  });

  it('does not send the config when loading failed', async () => {
    serve({ loadFails: true });
    render(<GoalStudyPanel goalId={7} />);
    fireEvent.click(await screen.findByRole('button', { name: 'study.configure' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('study.settings.loadFailed');
    expect(saveButton()).toBeDisabled();
    fireEvent.click(saveButton());
    expect(puts()).toHaveLength(0);
  });

  it('opens the settings by itself when there are no kinds', async () => {
    serve({ summary: [], stored: { projectId: 7, kinds: [], fields: [] } });
    render(<GoalStudyPanel goalId={7} />);
    expect(
      await screen.findByRole('button', { name: 'study.settings.addKind' }),
    ).toBeInTheDocument();
  });

  it('shows why the summary cannot be read and keeps the settings button', async () => {
    serve();
    apiFetch.mockImplementation(async () => {
      throw new Error('network down');
    });
    render(<GoalStudyPanel goalId={7} />);
    const panel = await screen.findByRole('region', { name: 'study.title' });
    expect(await within(panel).findByRole('alert')).toHaveTextContent('study.loadFailed');
    expect(within(panel).getByRole('button', { name: 'study.configure' })).toBeInTheDocument();
  });

  const passed = kindSummary({
    recent: [attempt(1, 70)],
    status: 'pass',
    weakestField: { id: 'f1', name: 'ネットワーク', count: 3 },
  });
  const change = (label: string, value: string) =>
    fireEvent.change(screen.getByLabelText(label), { target: { value } });
  const press = (name: string) => fireEvent.click(screen.getByRole('button', { name }));

  /** The first summary shows `passed`; the one read after a save is `reload`. */
  function serveThenReload(reload: () => Promise<unknown>) {
    serve({ summary: [passed] });
    const base = apiFetch.getMockImplementation()!;
    let reads = 0;
    apiFetch.mockImplementation((url: string, init?: unknown) =>
      url === SUMMARY_URL && ++reads > 1 ? reload() : base(url, init),
    );
  }

  it.each([
    ['a removed kind', () => press('study.settings.removeKind')],
    ['a raised pass line', () => change('study.settings.passingScore', '80')],
    ['a removed weakest field', () => press('study.settings.removeField')],
    [
      'renamed kind and field',
      () => {
        change('study.settings.kindName', '科目B');
        change('study.settings.fieldName', 'LAN');
      },
    ],
    [
      'every kind removed',
      () => {
        press('study.settings.removeKind');
        press('study.settings.removeField');
      },
    ],
  ])('shows no old result when the reload after %s fails', async (_name, edit) => {
    serveThenReload(async () => {
      throw new Error('network down');
    });
    render(<GoalStudyPanel goalId={7} />);
    await screen.findByText('study.status.pass');
    await openSettings();
    edit();
    fireEvent.click(saveButton());
    expect(await screen.findByRole('alert')).toHaveTextContent('study.loadFailed');
    expect(screen.queryByRole('article')).toBeNull();
    expect(
      screen.getAllByRole('listitem').filter((li) => li.hasAttribute('aria-current')),
    ).toHaveLength(0);
  });

  it('hides the old result while the reload after a save is pending', async () => {
    serveThenReload(() => new Promise(() => {}));
    render(<GoalStudyPanel goalId={7} />);
    await screen.findByText('study.status.pass');
    await openSettings();
    change('study.settings.passingScore', '80');
    await act(async () => void fireEvent.click(saveButton()));
    expect(screen.queryByRole('article')).toBeNull();
  });

  it('ignores a late summary response', async () => {
    let releaseFirst: (value: unknown) => void = () => {};
    let calls = 0;
    serve();
    const base = apiFetch.getMockImplementation()!;
    apiFetch.mockImplementation((url: string, init?: unknown) => {
      if (url !== SUMMARY_URL) return base(url, init);
      calls += 1;
      if (calls === 1) return new Promise((resolve) => (releaseFirst = resolve));
      return Promise.resolve({
        projectId: 7,
        kinds: [kindSummary({ recent: [attempt(2, 88)], status: 'pass' })],
      });
    });
    render(<GoalStudyPanel goalId={7} />);
    // The first summary is still pending, so open the settings and save: that reloads it.
    fireEvent.click(await screen.findByRole('button', { name: 'study.configure' }));
    await screen.findByDisplayValue('科目A');
    fireEvent.click(saveButton());
    await screen.findByText('88');
    await act(async () => releaseFirst({ projectId: 7, kinds: [kindSummary()] }));
    expect(screen.getByText('88')).toBeInTheDocument();
    expect(screen.queryByText('study.status.none')).toBeNull();
  });
});
