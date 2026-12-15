/**
 * post-verify-store
 *
 * Holds the coarse post-verify state of each task, as the workflow files
 * response reported it. Lets the run-log header use the same word as the
 * status badge without a request of its own. Not responsible for fetching.
 */
import { create } from 'zustand';

interface PostVerifyStore {
  byTask: Record<number, string | null>;
  /** Records the value of the latest response for a task. / 最新の応答の値を記録 */
  set: (taskId: number, postVerify: string | null) => void;
}

export const usePostVerifyStore = create<PostVerifyStore>()((set) => ({
  byTask: {},
  set: (taskId, postVerify) =>
    set((s) =>
      s.byTask[taskId] === postVerify ? s : { byTask: { ...s.byTask, [taskId]: postVerify } },
    ),
}));
