import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { TaskIdChip } from './TaskIdChip';

// next-intl mock echoes the key back so assertions target the key path.
vi.mock('next-intl', () => ({
  useTranslations: () => (key: string) => key,
}));

describe('TaskIdChip', () => {
  const writeText = vi.fn(() => Promise.resolve());

  beforeEach(() => {
    writeText.mockClear();
    Object.assign(navigator, { clipboard: { writeText } });
  });

  it('shows the ID with a # prefix', () => {
    render(<TaskIdChip id={1781} />);
    expect(screen.getByRole('button').textContent).toBe('#1781');
  });

  it('prefixes the label only when asked', () => {
    const { rerender } = render(<TaskIdChip id={1781} withLabel />);
    expect(screen.getByRole('button').textContent).toBe('taskCard.taskIdLabel#1781');
    rerender(<TaskIdChip id={1781} />);
    expect(screen.getByRole('button').textContent).toBe('#1781');
  });

  it('copies the ID and does not let the click reach the row', async () => {
    const onRowClick = vi.fn();
    render(
      <div onClick={onRowClick}>
        <TaskIdChip id={1781} />
      </div>,
    );
    fireEvent.click(screen.getByRole('button'));
    expect(writeText).toHaveBeenCalledWith('#1781');
    expect(onRowClick).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(screen.getByRole('button').getAttribute('title')).toBe('taskCard.taskIdCopied'),
    );
  });
});
