/**
 * TaskCardAutoRunQueueBadge terminal-question test
 *
 * Pins that a cancelled/done task with a leftover awaiting_question is not treated as
 * "waiting for an answer" by the badge. Not a test of the other badge branches.
 */
import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import TaskCardAutoRunQueueBadge from './TaskCardAutoRunQueueBadge';
import type { Task } from '@/types';

vi.mock('next-intl', () => ({ useTranslations: () => (key: string) => key }));
// The "next up" badge is what appears when the question-wait suppression does NOT apply.
vi.mock('./TaskCardNextUpWaitBadge', () => ({
  default: () => <span data-testid="next-up">next-up</span>,
}));

const picked = (status: string): Task =>
  ({
    id: 1,
    title: 'Task',
    status,
    workflowStatus: 'awaiting_question',
    autoRunCurrent: true,
  }) as unknown as Task;

describe('TaskCardAutoRunQueueBadge awaiting_question', () => {
  it('does not treat cancelled awaiting_question as awaiting answer', () => {
    render(<TaskCardAutoRunQueueBadge task={picked('cancelled')} isExecuting={false} />);
    expect(screen.getByTestId('next-up')).toBeTruthy();
  });

  it('does not treat done awaiting_question as awaiting answer', () => {
    render(<TaskCardAutoRunQueueBadge task={picked('done')} isExecuting={false} />);
    expect(screen.getByTestId('next-up')).toBeTruthy();
  });

  it('still treats live awaiting_question as awaiting answer', () => {
    render(<TaskCardAutoRunQueueBadge task={picked('in-progress')} isExecuting={false} />);
    expect(screen.queryByTestId('next-up')).toBeNull();
  });
});
