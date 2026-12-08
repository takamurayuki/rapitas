import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import TaskCardSupervisorPickBadge from './TaskCardSupervisorPickBadge';
import { getUserLabels, isSupervisorPick } from '@/utils/labels';

vi.mock('next-intl', () => ({
  useTranslations: () => (key: string) => key,
}));

describe('TaskCardSupervisorPickBadge', () => {
  it('shows the named badge with its explanation when the task carries the pick', () => {
    render(<TaskCardSupervisorPickBadge labels={'["supervisor-pick"]'} />);
    const badge = screen.getByTestId('supervisor-pick-badge');
    expect(badge).toHaveTextContent('taskCard.supervisorPickLabel');
    expect(badge).toHaveAttribute('title', 'taskCard.supervisorPickTooltip');
  });

  it('keeps the badge while the picked task is still to run', () => {
    render(<TaskCardSupervisorPickBadge labels={'["supervisor-pick"]'} status="in-progress" />);
    expect(screen.getByTestId('supervisor-pick-badge')).toBeInTheDocument();
  });

  it('renders nothing once the picked task is done, even if the label was left on', () => {
    const { container } = render(
      <TaskCardSupervisorPickBadge labels={'["supervisor-pick"]'} status="done" />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it('renders nothing without the pick', () => {
    const { container } = render(<TaskCardSupervisorPickBadge labels={'["other"]'} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('renders nothing for missing or broken labels', () => {
    const { container } = render(<TaskCardSupervisorPickBadge labels={'not json'} />);
    expect(container).toBeEmptyDOMElement();
    expect(isSupervisorPick(null)).toBe(false);
  });
});

describe('labels helpers for the supervisor pick', () => {
  it('reads the pick from a JSON string and from an array', () => {
    expect(isSupervisorPick('["a","supervisor-pick"]')).toBe(true);
    expect(isSupervisorPick(['supervisor-pick'])).toBe(true);
    expect(isSupervisorPick('["a"]')).toBe(false);
  });

  it('leaves the pick out of the labels a user gave', () => {
    expect(getUserLabels('["a","supervisor-pick","b"]')).toEqual(['a', 'b']);
    expect(getUserLabels('["supervisor-pick"]')).toEqual([]);
  });
});
