/**
 * useHomeSelection
 *
 * Pins the bulk-selection handlers that used to live inside HomeClientPage.
 */
import { describe, it, expect, vi } from 'vitest';
import { renderHook } from '@testing-library/react';
import type { Task } from '@/types';
import { useHomeSelection } from '../useHomeSelection';

const tasks = (...ids: number[]) => ids.map((id) => ({ id })) as unknown as Task[];

function setup(overrides: Partial<Parameters<typeof useHomeSelection>[0]> = {}) {
  const params = {
    paginatedTasks: tasks(1, 2, 3),
    selectedTasks: new Set<number>(),
    setSelectedTasks: vi.fn(),
    isSelectionMode: true,
    setIsSelectionMode: vi.fn(),
    isTaskExecuting: (id: number) => id === 2,
    ...overrides,
  };
  const { result } = renderHook(() => useHomeSelection(params));
  return { params, handlers: result.current };
}

describe('useHomeSelection', () => {
  it('selects every task except the executing ones', () => {
    const { params, handlers } = setup();
    handlers.handleSelectAll();
    expect(params.setSelectedTasks).toHaveBeenCalledWith(new Set([1, 3]));
    expect(params.setIsSelectionMode).not.toHaveBeenCalled();
  });

  it('clears the selection and leaves selection mode when all are selected', () => {
    const { params, handlers } = setup({ selectedTasks: new Set([1, 3]) });
    handlers.handleSelectAll();
    expect(params.setSelectedTasks).toHaveBeenCalledWith(new Set());
    expect(params.setIsSelectionMode).toHaveBeenCalledWith(false);
  });

  it('stays in selection mode when there is nothing selectable', () => {
    const { params, handlers } = setup({ paginatedTasks: [] });
    handlers.handleSelectAll();
    expect(params.setSelectedTasks).toHaveBeenCalledWith(new Set());
    expect(params.setIsSelectionMode).not.toHaveBeenCalled();
  });

  it.each([true, false])('toggles selection mode from %s and empties the selection', (mode) => {
    const { params, handlers } = setup({ isSelectionMode: mode });
    handlers.handleToggleSelectionMode();
    expect(params.setIsSelectionMode).toHaveBeenCalledWith(!mode);
    expect(params.setSelectedTasks).toHaveBeenCalledWith(new Set());
  });
});
