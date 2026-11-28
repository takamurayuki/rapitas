/**
 * ci-repair-publish fixture
 *
 * An in-memory PR branch (local HEAD, remote head, uncommitted files) with
 * git / commit / push fakes, shared by the CI-repair round tests. Not a test
 * file itself.
 */
import { deriveCiRepairRound, type RoundTransitionRow } from './round-state';
import type { CiRepairPublishDeps } from './ci-repair-publish';
import type { RecordTransitionInput } from '../transition-recorder';

export const F = 'f'.repeat(40);
export const N = 'a'.repeat(40);
export const MERGED = 'b'.repeat(40);
export const UPSTREAM = 'c'.repeat(40);
export const BRANCH = 'bugfix/t1-fix';

/** Mutable state of the fake repository. */
export interface FakeRepo {
  local: string;
  remote: string;
  dirty: string[];
  currentBranch: string;
  /** Remote advanced (update-branch): a push without merging is non-fast-forward. */
  remoteAhead: boolean;
  mergeConflicts: boolean;
  fetchFails: boolean;
  pushError: string | null;
  preSaveOk: boolean;
  commitFails: boolean;
  /** Return values of successive isCancelled calls (last one repeats). */
  cancelled: boolean[];
  pushes: string[];
  /** Every push call, successful or not. */
  pushAttempts: number;
  /** Task ids whose running queue item was released. */
  released: number[];
  gitCalls: string[][];
  records: RecordTransitionInput[];
}

/** A fresh repo: HEAD and remote at the failed SHA, one uncommitted fix. */
export function makeRepo(over: Partial<FakeRepo> = {}): FakeRepo {
  return {
    local: F,
    remote: F,
    dirty: ['src/fix.ts'],
    currentBranch: BRANCH,
    remoteAhead: false,
    mergeConflicts: false,
    fetchFails: false,
    pushError: null,
    preSaveOk: true,
    commitFails: false,
    cancelled: [false],
    pushes: [],
    pushAttempts: 0,
    released: [],
    gitCalls: [],
    records: [],
    ...over,
  };
}

/** Transition rows of a first CI-repair round: an older hold, then ci_repair at F. */
export function firstRoundRows(): RoundTransitionRow[] {
  return [
    { cause: 'verify_awaiting_required_merge', createdAt: new Date(1_000), metadata: '{}' },
    { cause: 'ci_repair', createdAt: new Date(2_000), metadata: JSON.stringify({ headSha: F }) },
  ];
}

/**
 * Build fully-faked publish deps over `repo`.
 *
 * @param repo - Fake repository state / 偽のリポジトリ状態
 * @param rows - Transition rows the round is derived from / 遷移行
 * @returns Deps for pushCiRepairFixIfDue / 公開処理の依存
 */
export function fakeDeps(
  repo: FakeRepo,
  rows: RoundTransitionRow[] = firstRoundRows(),
): CiRepairPublishDeps {
  let cancelIdx = 0;
  return {
    readRound: async () => deriveCiRepairRound(rows),
    isCancelled: async () => {
      const v = repo.cancelled[Math.min(cancelIdx, repo.cancelled.length - 1)] ?? false;
      cancelIdx++;
      return v;
    },
    resolveTarget: async () => ({ prNumber: 7, branch: BRANCH, cwd: '/wt', baseBranch: 'develop' }),
    listChanges: async () => [...repo.dirty],
    preSave: async () => ({ ok: repo.preSaveOk, summary: repo.preSaveOk ? 'ok' : 'secret=NG(1)' }),
    commit: async () => {
      if (repo.commitFails) return { success: false, error: 'commit hook failed' };
      // First fix lands as N; a later pass stacks a distinct commit on top.
      repo.local = repo.local === F ? N : 'd'.repeat(40);
      repo.dirty = [];
      return { success: true, hash: N };
    },
    git: async (args) => {
      repo.gitCalls.push(args);
      const [cmd, a1] = args;
      if (cmd === 'fetch') {
        if (repo.fetchFails) throw new Error('could not resolve host');
        return '';
      }
      if (cmd === 'rev-parse' && a1 === '--abbrev-ref') return repo.currentBranch;
      if (cmd === 'rev-parse' && a1 === 'HEAD') return repo.local;
      if (cmd === 'rev-parse') return repo.remoteAhead ? UPSTREAM : repo.remote;
      if (cmd === 'status') return repo.dirty.map((f) => ` M ${f}`).join('\n');
      if (cmd === 'merge' && a1 === '--abort') return '';
      if (cmd === 'merge') {
        if (repo.mergeConflicts) throw new Error('CONFLICT (content): Merge conflict');
        repo.local = MERGED;
        repo.remoteAhead = false;
        return '';
      }
      throw new Error(`unexpected git ${args.join(' ')}`);
    },
    push: async (_cwd, branch) => {
      repo.pushAttempts++;
      if (repo.pushError) return { success: false, error: repo.pushError };
      if (repo.remoteAhead) {
        return { success: false, error: '! [rejected] (non-fast-forward)' };
      }
      repo.remote = repo.local;
      repo.pushes.push(`${branch}@${repo.local}`);
      return { success: true };
    },
    record: async (input) => {
      repo.records.push(input);
    },
    readWorkflowStatus: async () => 'in_progress',
    releaseQueueItem: async (taskId) => {
      repo.released.push(taskId);
    },
  };
}
