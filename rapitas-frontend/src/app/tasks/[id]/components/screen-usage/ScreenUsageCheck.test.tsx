/**
 * ScreenUsageCheck.test (#2285)
 *
 * The 14-day question in the task detail: nothing without a question, the reason field
 * only for the two complaints, the approval of a proposal, and that the task detail body
 * carries the panel.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, configure } from '@testing-library/react';

// NOTE: the waits only wait longer under the self-verification load (task 1604).
configure({ asyncUtilTimeout: 5000 });
vi.setConfig({ testTimeout: 20000 });

vi.mock('next-intl', () => ({
  useTranslations: (ns: string) => (key: string, vals?: Record<string, unknown>) =>
    vals ? `${ns}.${key}:${Object.values(vals).join(',')}` : `${ns}.${key}`,
}));
vi.mock('@/feature/tasks/components/detail/CompactTaskDetailCard', () => ({
  default: () => null,
}));
vi.mock('../SubtaskSection', () => ({ default: () => null }));
vi.mock('../TaskAISection', () => ({ default: () => null }));
vi.mock('../TaskWorkflowSection', () => ({ default: () => null }));
vi.mock('../TaskPreviewSection', () => ({ default: () => null }));

import ScreenUsageCheck from './ScreenUsageCheck';
import TaskDetailViewBody, { type TaskDetailViewBodyProps } from '../TaskDetailViewBody';

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: Record<string, unknown> | null;
}
let calls: Call[] = [];
let view: Record<string, unknown>;
let postStatus = 200;
let readFails = false;

const asked = { state: 'asked', title: '一覧の画面', answer: null };
const proposal = {
  state: 'proposal',
  title: '一覧の画面',
  answer: { choice: 'unused', reason: '入口が無い' },
};

beforeEach(() => {
  calls = [];
  view = asked;
  postStatus = 200;
  readFails = false;
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    calls.push({
      url: String(url),
      method: init?.method ?? 'GET',
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: init?.body ? JSON.parse(String(init.body)) : null,
    });
    const status = init?.method === 'POST' ? postStatus : readFails ? 500 : 200;
    return { ok: status < 400, status, json: async () => view } as Response;
  });
});
afterEach(() => vi.unstubAllGlobals());

const posts = () => calls.filter((c) => c.method === 'POST');
const panel = () => document.querySelector('#td-usage-followup');
const press = (name: string) => fireEvent.click(screen.getByText(`screenUsage.${name}`));
const shown = () => waitFor(() => expect(panel()).not.toBeNull());

describe('ScreenUsageCheck', () => {
  it.each([
    ['there is no question', 'none'],
    ['the question is closed', 'closed'],
  ])('renders nothing when %s', async (_name, state) => {
    view = { state, title: '', answer: null };
    const { container } = render(<ScreenUsageCheck taskId={1} />);
    await waitFor(() => expect(calls).toHaveLength(1));
    await Promise.resolve();
    expect(container.innerHTML).toBe('');
  });

  it('renders nothing when the read fails', async () => {
    readFails = true;
    const { container } = render(<ScreenUsageCheck taskId={1} />);
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(container.innerHTML).toBe('');
  });

  it('shows the reason field only for the two complaints', async () => {
    render(<ScreenUsageCheck taskId={1} />);
    await shown();
    expect(document.querySelector('textarea')).toBeNull();
    press('useful');
    expect(document.querySelector('textarea')).toBeNull();
    press('inconvenient');
    expect(document.querySelector('textarea')).not.toBeNull();
    press('unused');
    expect(document.querySelector('textarea')).not.toBeNull();
    expect(screen.queryByText('screenUsage.approve')).toBeNull();
  });

  it('sends the answer once with the human header, then offers the approval', async () => {
    render(<ScreenUsageCheck taskId={1} />);
    await shown();
    press('unused');
    fireEvent.change(document.querySelector('textarea')!, { target: { value: '入口が無い' } });
    view = proposal;
    press('send');
    press('send');
    await waitFor(() => expect(screen.getByText('screenUsage.approve')).toBeTruthy());
    expect(posts()).toHaveLength(1);
    expect(posts()[0].url).toContain('/workflow/tasks/1/screen-usage/answer');
    expect(posts()[0].headers['X-Rapitas-Source']).toBe('ui');
    expect(posts()[0].body).toEqual({ choice: 'unused', reason: '入口が無い' });
    expect(screen.queryByText('screenUsage.send')).toBeNull();
    expect(screen.getByText('screenUsage.proposalBody:一覧の画面')).toBeTruthy();
    expect((screen.getAllByRole('radio')[2] as HTMLInputElement).checked).toBe(true);
  });

  // WCAG 1.4.11 asks 3:1 for the edge of an input or button. zinc-500 is 4.8:1 on white and
  // about 3.1:1 on zinc-800; zinc-300 and zinc-600 measured 1.48:1 and 1.93:1.
  it('draws the reason field and the dismiss button with a visible edge', async () => {
    view = proposal;
    render(<ScreenUsageCheck taskId={1} />);
    await shown();
    const edged = [
      document.querySelector('textarea')!,
      screen.getByText('screenUsage.dismiss').closest('button')!,
    ];
    for (const element of edged) {
      expect(element.classList).toContain('border-zinc-500');
      expect(element.classList).toContain('dark:border-zinc-500');
    }
  });

  // The person asked for no accent line when reviewing the finished screen.
  it('has the same plain edge on all four sides, without a left accent line', async () => {
    render(<ScreenUsageCheck taskId={1} />);
    await shown();
    expect(panel()!.className).not.toMatch(/border-l-|indigo/);
  });

  it.each(['approve', 'dismiss'])('sends %s and closes the panel', async (action) => {
    view = proposal;
    render(<ScreenUsageCheck taskId={1} />);
    await shown();
    view = { ...proposal, state: 'closed' };
    press(action);
    await waitFor(() => expect(panel()).toBeNull());
    expect(posts()[0].url).toContain(`/screen-usage/${action}`);
    expect(posts()[0].headers['X-Rapitas-Source']).toBe('ui');
  });

  it('keeps the input and says so when the send is refused', async () => {
    postStatus = 409;
    render(<ScreenUsageCheck taskId={1} />);
    await shown();
    press('inconvenient');
    fireEvent.change(document.querySelector('textarea')!, { target: { value: '遅い' } });
    press('send');
    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy());
    expect(document.querySelector('textarea')!.value).toBe('遅い');
  });

  it('never draws a late response of the task shown before', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    vi.stubGlobal('fetch', async (url: string) => {
      if (url.includes('/tasks/1/')) await gate;
      const state = url.includes('/tasks/1/') ? asked : { state: 'none', title: '', answer: null };
      return { ok: true, status: 200, json: async () => state } as Response;
    });
    const { rerender } = render(<ScreenUsageCheck taskId={1} />);
    rerender(<ScreenUsageCheck taskId={2} />);
    release();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(panel()).toBeNull();
  });

  it('appears in the task detail body', async () => {
    const props = {
      task: { id: 1, subtasks: [], theme: null },
      taskId: 1,
      taskActions: {},
      commentSystem: {},
      aiSectionProps: {},
      resources: [],
      comments: [],
    } as unknown as TaskDetailViewBodyProps;
    render(<TaskDetailViewBody {...props} />);
    await shown();
  });
});
