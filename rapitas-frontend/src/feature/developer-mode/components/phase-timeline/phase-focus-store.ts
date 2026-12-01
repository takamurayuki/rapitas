'use client';

/**
 * phase-timeline/phase-focus-store
 *
 * Hand-off for "open this task's implement phase in the execution log" from
 * outside the timeline. The matching PhaseTimeline applies and clears it; a
 * request nobody mounted for stays until one does.
 */

import { create } from 'zustand';

interface PhaseFocusState {
  request: { taskId: number } | null;
  requestImplement: (taskId: number) => void;
  clear: () => void;
}

export const usePhaseFocusStore = create<PhaseFocusState>((set) => ({
  request: null,
  requestImplement: (taskId) => set({ request: { taskId } }),
  clear: () => set({ request: null }),
}));
