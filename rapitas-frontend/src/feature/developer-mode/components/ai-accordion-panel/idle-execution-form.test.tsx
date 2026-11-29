/**
 * IdleExecutionForm tests — the settings shown before a task's first run.
 *
 * 2026-11-29: the per-run instruction box was removed (instructions live in the
 * task description) and the branch settings, once hidden behind 詳細設定, are
 * always visible.
 */
import { fireEvent, render, screen } from '@testing-library/react';
import { IdleExecutionForm } from './idle-execution-form';

vi.mock('next-intl', () => ({
  useTranslations: () => (key: string) => key,
}));

function renderForm(overrides: Partial<Parameters<typeof IdleExecutionForm>[0]> = {}) {
  const props = {
    optimizedPrompt: null,
    branchName: '',
    baseBranch: 'develop',
    baseBranches: ['develop', 'main'],
    onSetBranchName: vi.fn<(v: string) => void>(),
    onSetBaseBranch: vi.fn<(v: string) => void>(),
    ...overrides,
  };
  render(<IdleExecutionForm {...props} />);
  return props;
}

describe('IdleExecutionForm', () => {
  test('has no instruction box: instructions are written in the task', () => {
    renderForm();
    expect(screen.queryByRole('textbox', { name: 'instructionAriaLabel' })).toBeNull();
    expect(screen.getByText('instructionsInTask')).toBeInTheDocument();
  });

  test('shows the base branch and branch name without opening anything', () => {
    renderForm();
    expect(screen.queryByText('detailsToggle')).toBeNull();
    expect(screen.getByLabelText('baseBranchLabel')).toBeInTheDocument();
    expect(screen.getByLabelText('branchNameLabel')).toBeInTheDocument();
  });

  test('passes branch edits up', () => {
    const props = renderForm();
    fireEvent.change(screen.getByLabelText('baseBranchLabel'), { target: { value: 'main' } });
    fireEvent.change(screen.getByLabelText('branchNameLabel'), {
      target: { value: 'feature/x' },
    });
    expect(props.onSetBaseBranch).toHaveBeenCalledWith('main');
    expect(props.onSetBranchName).toHaveBeenCalledWith('feature/x');
  });

  test('marks an applied optimized prompt', () => {
    renderForm({ optimizedPrompt: 'optimized' });
    expect(screen.getByText('optimizedPromptApplied')).toBeInTheDocument();
  });
});
