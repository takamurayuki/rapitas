import { describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { pageOfTask, useRevealTaskInList } from './useRevealTaskInList';

describe('pageOfTask', () => {
  const ids = [10, 11, 12, 13, 14, 15, 16];

  it('finds the page that holds the task', () => {
    expect(pageOfTask(ids, 10, 3)).toBe(1);
    expect(pageOfTask(ids, 12, 3)).toBe(1);
    expect(pageOfTask(ids, 13, 3)).toBe(2);
    expect(pageOfTask(ids, 16, 3)).toBe(3);
  });

  it('is null when the filters hide the task', () => {
    expect(pageOfTask(ids, 99, 3)).toBeNull();
  });
});

describe('useRevealTaskInList', () => {
  it('moves the list to the task page and scrolls to its card', () => {
    vi.useFakeTimers();
    const raf = vi
      .spyOn(window, 'requestAnimationFrame')
      .mockImplementation((cb: FrameRequestCallback) => {
        cb(0);
        return 1;
      });
    const card = document.createElement('div');
    card.dataset.taskId = '13';
    card.scrollIntoView = vi.fn();
    document.body.appendChild(card);
    const setCurrentPage = vi.fn();

    const { result } = renderHook(() =>
      useRevealTaskInList({ orderedIds: [10, 11, 12, 13], itemsPerPage: 3, setCurrentPage }),
    );
    let found = false;
    act(() => {
      found = result.current(13);
    });

    expect(found).toBe(true);
    expect(setCurrentPage).toHaveBeenCalledWith(2);
    expect(card.scrollIntoView).toHaveBeenCalled();
    expect(card.classList.contains('ring-2')).toBe(true);
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(card.classList.contains('ring-2')).toBe(false);

    card.remove();
    raf.mockRestore();
    vi.useRealTimers();
  });

  it('leaves the page alone for a task the filters hide', () => {
    const setCurrentPage = vi.fn();
    const { result } = renderHook(() =>
      useRevealTaskInList({ orderedIds: [10, 11], itemsPerPage: 3, setCurrentPage }),
    );
    expect(result.current(99)).toBe(false);
    expect(setCurrentPage).not.toHaveBeenCalled();
  });
});
