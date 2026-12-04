import { render, screen } from '@testing-library/react';
import WorkflowModeChip from './WorkflowModeChip';
import type { Task } from '@/types';

// The mock echoes the key (plus values) so assertions target key paths.
vi.mock('next-intl', () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key}:${JSON.stringify(values)}` : key,
}));

const task = (over: Partial<Task>) => ({ id: 1, ...over }) as Task;

/**
 * Before the researcher assesses it, a task has no complexity score. The chip
 * must then read 「複雑度 -」 in grey and not name a difficulty (2026-11-29):
 * a mode label next to an unknown score looked like an assessed difficulty.
 */
describe('WorkflowModeChip without a complexity score', () => {
  it('shows only 「複雑度 -」 in grey, with no difficulty label', () => {
    const { container } = render(
      <WorkflowModeChip task={task({ workflowMode: 'standard', complexityScore: null })} />,
    );
    expect(screen.getByText('taskWorkflowSection.complexityPending')).toBeInTheDocument();
    expect(screen.queryByText(/modeStandard/)).toBeNull();
    expect(container.querySelector('span')?.className).toContain('bg-zinc-100');
  });

  it('still shows the difficulty and score once assessed', () => {
    render(<WorkflowModeChip task={task({ workflowMode: 'standard', complexityScore: 42 })} />);
    expect(screen.getByText(/modeStandard/)).toBeInTheDocument();
    expect(screen.getByText(/complexitySuffix.*42/)).toBeInTheDocument();
  });
});
