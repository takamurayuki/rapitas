/**
 * LogJumpButtons tests — the jump-to-top / jump-to-bottom buttons on the phase
 * tab row (2026-11-29) call the pane's controls and disable at either end.
 */
import { createRef } from 'react';
import { fireEvent, render, renderHook, act, screen } from '@testing-library/react';
import { LogJumpButtons, useLogJumpState, type LogScrollControls } from '../LogJumpButtons';

vi.mock('next-intl', () => ({ useTranslations: () => (key: string) => key }));

function setup(position: { atTop: boolean; atBottom: boolean }) {
  const controlsRef =
    createRef<LogScrollControls | null>() as React.MutableRefObject<LogScrollControls | null>;
  const controls = { toTop: vi.fn(), toBottom: vi.fn() };
  controlsRef.current = controls;
  render(<LogJumpButtons controlsRef={controlsRef} position={position} />);
  return controls;
}

describe('LogJumpButtons', () => {
  it('jumps to the top and to the bottom through the pane controls', () => {
    const controls = setup({ atTop: false, atBottom: false });
    fireEvent.click(screen.getByLabelText('scrollToTop'));
    fireEvent.click(screen.getByLabelText('scrollToBottom'));
    expect(controls.toTop).toHaveBeenCalledTimes(1);
    expect(controls.toBottom).toHaveBeenCalledTimes(1);
  });

  it('disables the button for the end the pane is already at', () => {
    setup({ atTop: true, atBottom: false });
    expect(screen.getByLabelText('scrollToTop')).toBeDisabled();
    expect(screen.getByLabelText('scrollToBottom')).not.toBeDisabled();
  });
});

describe('useLogJumpState', () => {
  it('starts at the top and follows the reported position', () => {
    const { result } = renderHook(() => useLogJumpState());
    expect(result.current.scrollPosition).toEqual({ atTop: true, atBottom: false });
    act(() => result.current.handleScrollPosition({ atTop: false, atBottom: true }));
    expect(result.current.scrollPosition).toEqual({ atTop: false, atBottom: true });
  });
});
