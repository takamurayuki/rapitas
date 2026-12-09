/**
 * Verification Environment Snapshot
 *
 * Gives the reuse code one shared computation of the environment id and its
 * per-component hashes. Not responsible for deciding what is reusable.
 */
import * as environment from './verification-environment';
import {
  noteEnvironmentMismatch,
  type EnvironmentMismatch,
} from './verification-environment-mismatch';
import type { FinishPayload } from './verification-job-record';

/** Component name to hash of its value. */
export type EnvironmentParts = Record<string, string>;

/** An environment id getter that can also hand out the component hashes. */
export interface EnvironmentNow {
  (): Promise<string | null>;
  /** Component hashes; null when unavailable (older mocks, unidentified part). */
  parts?: () => Promise<EnvironmentParts | null>;
}

/**
 * Compute the environment once and share it.
 *
 * NOTE: `computeEnvironmentSnapshot` is looked up on the namespace, not
 * imported by name: test files that mock './verification-environment' with only
 * computeEnvironmentId would otherwise fail to load. Then there are no parts.
 *
 * @param taskId - Task to verify. / 対象タスクID
 * @param worktreePath - Task's agent worktree. / worktreeパス
 * @returns A getter for the id, carrying `parts`. / 識別子を返す関数
 */
export function environmentSnapshotOnce(taskId: number, worktreePath: string): EnvironmentNow {
  const withSnapshot = environment as {
    computeEnvironmentSnapshot?: typeof environment.computeEnvironmentSnapshot;
  };
  let first: Promise<{ id: string | null; parts: EnvironmentParts | null }> | undefined;
  const snapshot = () =>
    (first ??= (async () => {
      if (typeof withSnapshot.computeEnvironmentSnapshot === 'function') {
        const s = await withSnapshot.computeEnvironmentSnapshot(taskId, worktreePath);
        return { id: s?.id ?? null, parts: s?.parts ?? null };
      }
      return { id: await environment.computeEnvironmentId(taskId, worktreePath), parts: null };
    })());
  const now: EnvironmentNow = async () => (await snapshot()).id;
  now.parts = async () => (await snapshot()).parts;
  return now;
}

/**
 * Whether a finished run was measured in the environment the caller has now.
 * The environment is computed once, and only when a run qualifies on everything
 * else. The first run found in another environment has its differing components
 * reported (task 1886); the answer itself is only the id comparison.
 *
 * @param taskId - Task to look up. / 対象タスクID
 * @param environmentNow - The caller's getter, when it has one. / 呼び出し側の取得関数
 * @param report - Receives the differing components. / 差分の受け手
 * @returns A check by worktree path and finished run. / worktreeパスと完了記録で判定する関数
 */
export function environmentLookup(
  taskId: number,
  environmentNow?: EnvironmentNow,
  report?: (mismatch: EnvironmentMismatch) => void,
) {
  let current: EnvironmentNow | undefined = environmentNow;
  let compared = false;
  let idOnce: Promise<string | null> | undefined;
  return async (worktreePath: string, finish: FinishPayload): Promise<boolean> => {
    current ??= environmentSnapshotOnce(taskId, worktreePath);
    // NOTE: Asked once per search, as before: a getter that answers differently on
    // each call must not make later candidates match what earlier ones did not.
    const id = await (idOnce ??= current());
    if (id === finish.environmentId) return true;
    if (!compared) {
      compared = true;
      // A failed diagnostic must not hide a later pass that does match.
      try {
        noteEnvironmentMismatch(taskId, finish, (await current.parts?.()) ?? null, report);
      } catch {
        // Nothing to name; the answer below is unchanged.
      }
    }
    return false;
  };
}
