/**
 * TaskCardAutoRunQueueBadge — merge held by auto-run off (task 2074)
 *
 * The list row reads 「マージ待ち」 in the same shape as its 「CI 待ち」 badge. A stopped merge
 * reads 「自動マージ保留」 in a neutral tone on the card, the detail badge and the strip (task 2350).
 */
import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { TaskCardMetaRow } from './card-parts/TaskCardMetaRow';
import WorkflowStatusIndicator from '@/components/workflow/WorkflowStatusIndicator';
import { AutoRunPhaseSteps } from '@/app/home/_components/AutoRunPhaseSteps';
import type { TaskCardHook } from './useTaskCard';
import type { Task } from '@/types';
import task05 from '../../../../../messages/fragments/ja/05-task.json';
import autoRun from '../../../../../messages/fragments/ja/36-autoRun.json';

// Resolve keys against the real Japanese fragments so the test reads the shipped text.
vi.mock('next-intl', () => ({
  useTranslations: (ns: 'task' | 'autoRun') => (key: string) => {
    const root: unknown = ns === 'task' ? task05.task : autoRun.autoRun;
    const text = key
      .split('.')
      .reduce<unknown>((node, part) => (node as Record<string, unknown>)?.[part], root);
    return typeof text === 'string' ? text : key;
  },
}));

const card = (fields: Partial<Task>): Task =>
  ({
    id: 2070,
    title: 'Task',
    status: 'in-progress',
    workflowStatus: 'verify_done',
    priority: 'high',
    createdAt: '',
    updatedAt: '2026-12-20T00:00:00Z',
    ...fields,
  }) as Task;

const show = (fields: Partial<Task>, executionElapsed: string | null = null) =>
  render(
    <TaskCardMetaRow
      task={card(fields)}
      tc={{ executionElapsed, localSubtasks: [] } as unknown as TaskCardHook}
    />,
  );

const badge = () => screen.queryByTestId('post-verify-badge');
const HELD: Partial<Task> = { autoRunMergeHeld: true, postVerify: 'ci_waiting' };

describe('TaskCardAutoRunQueueBadge merge wait', () => {
  it('shows the merge-wait badge styled like CI wait', () => {
    const ci = show({ postVerify: 'ci_waiting' });
    const ciClass = badge()?.className;
    const ciDot = badge()?.firstElementChild?.outerHTML;
    ci.unmount();

    show(HELD);
    expect(badge()?.textContent).toBe('マージ待ち');
    expect(badge()?.getAttribute('title')).toBe('マージ待ち');
    expect(badge()?.className).toBe(ciClass);
    expect(badge()?.firstElementChild?.outerHTML).toBe(ciDot);
  });

  it('shows the merge wait even without a post-verify record', () => {
    show({ autoRunMergeHeld: true });
    expect(badge()?.textContent).toBe('マージ待ち');
  });

  it.each([
    ['an agent is running', HELD, '1分'],
    ['publication is running', { ...HELD, publicationStage: 'sync' }, null],
    ['the task is done', { ...HELD, status: 'done' }, null],
    ['a CI repair holds it', { ...HELD, autoRunCiRepairHold: { repairTaskId: null } }, null],
  ] as const)('does not read マージ待ち while %s', (_name, fields, elapsed) => {
    const { container } = show(fields as Partial<Task>, elapsed);
    expect(container.textContent).not.toContain('マージ待ち');
  });
});

describe('stopped auto-merge (task 2350)', () => {
  const STOPPED = { state: 'auto_merge_stopped', running: false };
  const expectNeutral = (el: Element | null | undefined) => {
    expect(el?.className).toContain('text-zinc-');
    expect(el?.className).not.toMatch(/amber|yellow|blue/);
    expect(el?.querySelector('svg.lucide-circle-alert')).not.toBeNull();
  };

  it('shows 自動マージ保留 instead of CI 待ち', () => {
    const { container } = show({ postVerify: STOPPED });
    expect(badge()?.textContent).toBe('自動マージ保留');
    expect(badge()?.getAttribute('title')).toBe('自動マージが止まっています');
    expect(container.textContent).not.toContain('CI 待ち');
    // The icon is the only child element: no working dot.
    expect(badge()?.children).toHaveLength(1);
    expectNeutral(badge());
  });

  it('indicator words a stopped merge in a neutral tone', () => {
    render(<WorkflowStatusIndicator status="verify_done" postVerify={STOPPED} />);
    const el = screen.getByText('自動マージ保留');
    expect(el.getAttribute('title')).toBe('自動マージが止まっています');
    expectNeutral(el);
  });

  it('strip words a stopped merge in a neutral tone', () => {
    render(
      <AutoRunPhaseSteps
        view={{ steps: [], waitingFor: null, postVerify: 'auto_merge_stopped' }}
      />,
    );
    const el = screen.getByTestId('post-verify-stage');
    expect(el.textContent).toBe('自動マージ保留');
    expect(el.querySelector('[data-current-dot]')).toBeNull();
    expectNeutral(el);
  });
});
