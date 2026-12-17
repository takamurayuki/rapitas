/**
 * WorkflowHeaderStatus — the workflow card states its status only beside the title:
 * the post-verify stop goes into the pill's tooltip, the CI-repair hold is a pill
 * in the same row, and the viewer words no status under the title.
 */
import { readFileSync } from 'node:fs';
import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { Task } from '@/types';
import ja from '../../../../../../messages/fragments/ja/36-autoRun.json';
import WorkflowHeaderStatus from './WorkflowHeaderStatus';

vi.mock('next-intl', () => ({
  useTranslations: () => (key: string, values?: Record<string, string | number>) => {
    const text = key
      .split('.')
      .reduce<unknown>((node, part) => (node as Record<string, unknown>)?.[part], ja.autoRun);
    if (typeof text !== 'string') return key;
    return text.replace(/\{(\w+)\}/g, (_, v: string) => String(values?.[v]));
  },
}));
vi.mock('@/utils/api', () => ({ API_BASE_URL: 'http://test:3001' }));

const task = (over: Partial<Task> = {}) => ({ id: 1, status: 'in-progress', ...over }) as Task;

describe('WorkflowHeaderStatus', () => {
  it('puts a cut-off post-verify stage into the pill tooltip, not into a line of its own', () => {
    const { container } = render(
      <WorkflowHeaderStatus
        taskId={1}
        task={task()}
        status="in_progress"
        verifyStop={{ stage: 'base_sync', result: 'interrupted', reason: null }}
      />,
    );
    expect(container.children).toHaveLength(1);
    expect(container.firstElementChild?.getAttribute('title')).toContain(
      'develop の取り込みの途中で途切れました',
    );
    expect(screen.queryByTestId('verify-stage-notice')).toBeNull();
  });

  it('adds no tooltip line for a stop that is not worded', () => {
    const { container } = render(
      <WorkflowHeaderStatus
        taskId={1}
        task={task()}
        status="in_progress"
        verifyStop={{ stage: 'push', result: 'stopped', reason: 'x' }}
      />,
    );
    expect(container.firstElementChild?.getAttribute('title')).toBeNull();
  });

  it('shows the CI-repair hold as a pill beside the status pill', () => {
    const { container } = render(
      <WorkflowHeaderStatus
        taskId={1}
        task={task({ autoRunCiRepairHold: { repairTaskId: 1554 } } as Partial<Task>)}
        status="plan_approved"
        verifyStop={null}
      />,
    );
    const hold = screen.getByRole('status');
    expect(hold).toHaveTextContent('#1554');
    expect(hold.tagName).toBe('SPAN');
    expect(hold.parentElement).toBe(container);
    expect(hold.className).not.toMatch(/amber/);
  });

  it('the viewer renders no status notice under the title', () => {
    const viewer = readFileSync('src/components/workflow/WorkflowViewer.tsx', 'utf8');
    expect(viewer).not.toMatch(/<VerifyStageNotice\b/);
  });
});
