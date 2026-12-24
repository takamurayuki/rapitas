/**
 * TaskStudyResultSection.test
 *
 * Recording one solved attempt on a task, through the real component with only
 * the network mocked.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { Task } from '@/types';

const apiFetch = vi.fn();

vi.mock('next-intl', () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key}:${JSON.stringify(values)}` : key,
}));
vi.mock('next/link', () => ({
  default: ({ href, children }: { href: string; children: React.ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));
vi.mock('@/lib/api-client', () => ({ apiFetch: (...args: unknown[]) => apiFetch(...args) }));
// The view body's other sections are out of scope; only the wiring is checked.
vi.mock('@/feature/tasks/components/detail/CompactTaskDetailCard', () => ({
  default: () => <div />,
}));
vi.mock('../TaskAISection', () => ({ default: () => null }));
vi.mock('../TaskWorkflowSection', () => ({ default: () => null }));
vi.mock('../TaskPreviewSection', () => ({ default: () => null }));
vi.mock('../SubtaskSection', () => ({ default: () => null }));
vi.mock('@/stores/execution-state-store', () => ({ useExecutionStateStore: () => false }));

import { TaskStudyResultSection } from '../TaskStudyResultSection';
import TaskDetailViewBody, { type TaskDetailViewBodyProps } from '../TaskDetailViewBody';

const CONFIG_URL = '/goals/7/study-config';
const POST_URL = '/tasks/5/study-results';

const config = {
  projectId: 7,
  kinds: [{ id: 'k1', name: '科目A', passingScore: 60, maxScore: 100 }],
  fields: [
    { id: 'f1', name: 'ネットワーク' },
    { id: 'f2', name: 'データベース' },
  ],
};
const task = { id: 5, projectId: 7, title: '過去問' } as unknown as Task;

function serve(opts: { stored?: unknown; loadFails?: boolean; post?: () => unknown } = {}) {
  apiFetch.mockImplementation(async (url: string) => {
    if (url === CONFIG_URL) {
      if (opts.loadFails) throw new Error('API Error: 500 - {"error":"読み込めません"}');
      return opts.stored ?? config;
    }
    if (url === POST_URL) return opts.post ? opts.post() : { id: 1 };
    throw new Error(`unexpected ${url}`);
  });
}

const posts = () => apiFetch.mock.calls.filter(([url]) => url === POST_URL);
const sent = () => JSON.parse(posts()[0][1].body);
const score = () => screen.getByLabelText(/^study\.entry\.score/) as HTMLInputElement;
const save = () => screen.getByRole('button', { name: 'study.entry.save' });

async function fill(value = '72') {
  fireEvent.change(await screen.findByLabelText('study.entry.kind'), { target: { value: 'k1' } });
  fireEvent.change(score(), { target: { value } });
}

describe('TaskStudyResultSection', () => {
  beforeEach(() => {
    apiFetch.mockReset();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('sends the typed result with blank mistakes as zero', async () => {
    serve();
    render(<TaskStudyResultSection task={task} />);
    await fill();
    fireEvent.change(screen.getByLabelText('ネットワーク'), { target: { value: '3' } });
    fireEvent.change(screen.getByLabelText('study.entry.solvedOn'), {
      target: { value: '2026-12-01' },
    });
    fireEvent.click(save());
    expect(await screen.findByText('study.entry.saved')).toBeInTheDocument();
    expect(sent()).toEqual({
      kindId: 'k1',
      score: 72,
      mistakes: [
        { fieldId: 'f1', count: 3 },
        { fieldId: 'f2', count: 0 },
      ],
      solvedOn: '2026-12-01',
    });
    expect(posts()[0][1].method).toBe('POST');
    expect(score().value).toBe('');
    expect((screen.getByLabelText('ネットワーク') as HTMLInputElement).value).toBe('');
    expect((screen.getByLabelText('study.entry.kind') as HTMLSelectElement).value).toBe('k1');
    expect(screen.getByRole('link', { name: 'study.entry.checkGoal' })).toHaveAttribute(
      'href',
      '/goals/detail?id=7',
    );
  });

  it('sends a score of zero as a number', async () => {
    serve();
    render(<TaskStudyResultSection task={task} />);
    await fill('0');
    fireEvent.click(save());
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(sent().score).toBe(0);
  });

  it('defaults the solved day to the local date', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    // Local midnight-plus: a UTC based default would give the previous day east of Greenwich.
    vi.setSystemTime(new Date(2026, 0, 2, 0, 30));
    serve();
    render(<TaskStudyResultSection task={task} />);
    const day = (await screen.findByLabelText('study.entry.solvedOn')) as HTMLInputElement;
    expect(day.value).toBe('2026-01-02');
  });

  it('keeps save off while a required value is blank', async () => {
    serve();
    render(<TaskStudyResultSection task={task} />);
    await screen.findByLabelText('study.entry.kind');
    expect(save()).toBeDisabled();
    await fill();
    expect(save()).toBeEnabled();
    fireEvent.change(score(), { target: { value: '' } });
    expect(save()).toBeDisabled();
    fireEvent.change(score(), { target: { value: '1' } });
    fireEvent.change(screen.getByLabelText('study.entry.solvedOn'), { target: { value: '' } });
    expect(save()).toBeDisabled();
    expect(posts()).toHaveLength(0);
  });

  it.each([
    ['no goal', { ...task, projectId: null }],
    ['a development task', { ...task, theme: { isDevelopment: true, workingDirectory: 'C:/x' } }],
    ['an agent task', { ...task, agentExecutable: true }],
  ])('renders nothing for a task that cannot keep results: %s', (_name, value) => {
    serve();
    const { container } = render(<TaskStudyResultSection task={value as unknown as Task} />);
    expect(container).toBeEmptyDOMElement();
    expect(apiFetch).not.toHaveBeenCalled();
  });

  it('renders nothing when the goal has no kinds', async () => {
    serve({ stored: { projectId: 7, kinds: [], fields: [] } });
    const { container } = render(<TaskStudyResultSection task={task} />);
    await waitFor(() => expect(apiFetch).toHaveBeenCalled());
    await act(async () => {});
    expect(container).toBeEmptyDOMElement();
  });

  it('draws no field inputs when the goal has no fields', async () => {
    serve({ stored: { ...config, fields: [] } });
    render(<TaskStudyResultSection task={task} />);
    await fill();
    expect(screen.queryByText('study.entry.mistakes')).toBeNull();
    fireEvent.click(save());
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(sent().mistakes).toEqual([]);
  });

  it('says why when the settings cannot be read', async () => {
    serve({ loadFails: true });
    render(<TaskStudyResultSection task={task} />);
    expect(await screen.findByRole('alert')).toHaveTextContent('読み込めません');
    expect(screen.queryByRole('button', { name: 'study.entry.save' })).toBeNull();
  });

  it('sends one result for a double click', async () => {
    serve();
    render(<TaskStudyResultSection task={task} />);
    await fill();
    const button = save();
    fireEvent.click(button);
    fireEvent.click(button);
    await screen.findByText('study.entry.saved');
    expect(posts()).toHaveLength(1);
  });

  it('locks every input while the result is on its way', async () => {
    let release: (value: unknown) => void = () => {};
    serve({ post: () => new Promise((resolve) => (release = resolve)) });
    render(<TaskStudyResultSection task={task} />);
    await fill();
    fireEvent.click(save());
    // A value typed now would be cleared by the response, so none can be typed.
    const labels = ['study.entry.kind', 'study.entry.solvedOn', 'ネットワーク', 'データベース'];
    for (const label of labels) expect(screen.getByLabelText(label)).toBeDisabled();
    expect(score()).toBeDisabled();
    await act(async () => release({ id: 1 }));
    for (const label of labels) expect(screen.getByLabelText(label)).toBeEnabled();
    expect(score()).toBeEnabled();
  });

  it('keeps the input and shows the backend reason on refusal', async () => {
    serve({
      post: () => {
        throw new Error('API Error: 400 - {"error":"点数は0〜100の整数で入力してください"}');
      },
    });
    render(<TaskStudyResultSection task={task} />);
    await fill('101');
    fireEvent.click(save());
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'study.entry.failed:{"reason":"点数は0〜100の整数で入力してください"}',
    );
    expect(score().value).toBe('101');
    expect(score()).toBeEnabled();
  });

  it('shows the queued state and clears the score', async () => {
    serve({ post: () => ({ queued: true }) });
    render(<TaskStudyResultSection task={task} />);
    await fill();
    fireEvent.change(screen.getByLabelText('ネットワーク'), { target: { value: '2' } });
    fireEvent.click(save());
    expect(await screen.findByText('study.queued.title')).toBeInTheDocument();
    expect(score().value).toBe('');
    expect(score()).toBeDisabled();
    expect((screen.getByLabelText('ネットワーク') as HTMLInputElement).value).toBe('');
    expect(save()).toBeDisabled();
    expect(screen.queryByText('study.entry.saved')).toBeNull();
  });

  it('re-enables the inputs when back online', async () => {
    serve({ post: () => ({ queued: true }) });
    render(<TaskStudyResultSection task={task} />);
    await fill();
    fireEvent.click(save());
    await screen.findByText('study.queued.title');
    // NOTE: The title can be in the DOM before the effect that listens for `online` has run; an
    // event sent in that gap is lost (failed on CI). Flush effects first.
    await act(async () => {});
    act(() => void window.dispatchEvent(new Event('online')));
    expect(score()).toBeEnabled();
    expect(screen.queryByText('study.queued.title')).toBeNull();
  });

  it('is drawn from the task view body', async () => {
    serve();
    const props = {
      task,
      taskId: 5,
      resolvedTaskId: '5',
      resources: [],
      comments: [],
      newComment: '',
      taskActions: {},
      commentSystem: {},
      showAIPanel: false,
    } as unknown as TaskDetailViewBodyProps;
    render(<TaskDetailViewBody {...props} />);
    expect(await screen.findByRole('region', { name: 'study.entry.title' })).toBeInTheDocument();
  });
});
