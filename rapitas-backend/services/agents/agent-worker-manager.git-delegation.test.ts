/**
 * agent-worker-manager.git-delegation.test.ts
 *
 * Verifies that AgentWorkerManager hands its git operations to agent-worker/git-api,
 * including the keep-list passed to stale-worktree cleanup.
 */
import { describe, it, expect, beforeEach } from 'bun:test';
import type { WorkerState } from './agent-worker/lifecycle';
import {
  KEEP_PATHS,
  freshState,
  initializeWorkerMock,
  mockCleanupStaleWorktrees,
  mockCommitChanges,
  mockComputeWorktreeKeepPaths,
  mockCreateBranch,
  mockCreateCommit,
  mockCreatePullRequest,
  mockCreateWorktree,
  mockGetDiff,
  mockGetFullGitDiff,
  mockGetGitDiff,
  mockMergePullRequest,
  mockRemoveWorktree,
  mockRevertChanges,
  resetAgentWorkerManagerMocks,
} from '../../tests/helpers/agent-worker-manager-mocks';

const { AgentWorkerManager } = await import('./agent-worker-manager');

/** Type-safe accessor for the manager's private mutable state, for test setup only. */
type ManagerWithPrivateState = { state: WorkerState };

describe('AgentWorkerManager', () => {
  let manager: InstanceType<typeof AgentWorkerManager>;

  beforeEach(() => {
    manager = AgentWorkerManager.getInstance();
    (manager as unknown as ManagerWithPrivateState).state = freshState();
    resetAgentWorkerManagerMocks();
  });

  describe('initialize', () => {
    it('渡された cleanup 関数は cleanupStaleWorktrees 経由で git.cleanupStaleWorktrees に委譲する', async () => {
      await manager.initialize();

      const cleanupFn = initializeWorkerMock.mock.calls[0][1] as (
        baseDir: string,
      ) => Promise<number>;
      mockCleanupStaleWorktrees.mockResolvedValueOnce(3);

      const result = await cleanupFn('/some/base/dir');

      expect(result).toBe(3);
      expect(mockComputeWorktreeKeepPaths).toHaveBeenCalledWith('/some/base/dir');
      expect(mockCleanupStaleWorktrees).toHaveBeenCalledWith(
        expect.any(Function),
        '/some/base/dir',
        KEEP_PATHS,
      );
    });
  });

  describe('git.* への委譲', () => {
    it('createBranch は git.createBranch に委譲する', async () => {
      mockCreateBranch.mockResolvedValueOnce(true);
      const result = await manager.createBranch('/repo', 'feature/x');
      expect(result).toBe(true);
      expect(mockCreateBranch).toHaveBeenCalledWith(expect.any(Function), '/repo', 'feature/x');
    });

    it('createWorktree は git.createWorktree にすべての引数を委譲する', async () => {
      mockCreateWorktree.mockResolvedValueOnce('/tmp/wt-1');
      const result = await manager.createWorktree('/repo', 'feature/x', 9, 'git@x', 'develop');
      expect(result).toBe('/tmp/wt-1');
      expect(mockCreateWorktree).toHaveBeenCalledWith(
        expect.any(Function),
        '/repo',
        'feature/x',
        9,
        'git@x',
        'develop',
      );
    });

    it('removeWorktree は git.removeWorktree に委譲し、戻り値をそのまま返す', async () => {
      mockRemoveWorktree.mockResolvedValueOnce(true);
      const result = await manager.removeWorktree('/repo', '/tmp/wt-1');
      expect(result).toBe(true);
      expect(mockRemoveWorktree).toHaveBeenCalledWith(expect.any(Function), '/repo', '/tmp/wt-1');
    });

    it('removeWorktree が false を返した場合はそのまま false を返す', async () => {
      mockRemoveWorktree.mockResolvedValueOnce(false);
      const result = await manager.removeWorktree('/repo', '/tmp/wt-1');
      expect(result).toBe(false);
    });

    it('cleanupStaleWorktrees は git.cleanupStaleWorktrees に委譲する', async () => {
      mockCleanupStaleWorktrees.mockResolvedValueOnce(2);
      const result = await manager.cleanupStaleWorktrees('/repo');
      expect(result).toBe(2);
      expect(mockComputeWorktreeKeepPaths).toHaveBeenCalledWith('/repo');
      expect(mockCleanupStaleWorktrees).toHaveBeenCalledWith(
        expect.any(Function),
        '/repo',
        KEEP_PATHS,
      );
    });

    it('commitChanges は git.commitChanges に委譲する', async () => {
      await manager.commitChanges('/repo', 'msg', 'title');
      expect(mockCommitChanges).toHaveBeenCalledWith(expect.any(Function), '/repo', 'msg', 'title');
    });

    it('createCommit は git.createCommit に委譲する', async () => {
      await manager.createCommit('/repo', 'msg');
      expect(mockCreateCommit).toHaveBeenCalledWith(expect.any(Function), '/repo', 'msg');
    });

    it('createPullRequest は git.createPullRequest に既定 baseBranch=main で委譲する', async () => {
      await manager.createPullRequest('/repo', 'title', 'body');
      expect(mockCreatePullRequest).toHaveBeenCalledWith(
        expect.any(Function),
        '/repo',
        'title',
        'body',
        'main',
      );
    });

    it('mergePullRequest は git.mergePullRequest に既定引数で委譲する', async () => {
      await manager.mergePullRequest('/repo', 5);
      expect(mockMergePullRequest).toHaveBeenCalledWith(
        expect.any(Function),
        '/repo',
        5,
        5,
        'master',
      );
    });

    it('getGitDiff は git.getGitDiff に委譲する', async () => {
      mockGetGitDiff.mockResolvedValueOnce('diff-text');
      const result = await manager.getGitDiff('/repo');
      expect(result).toBe('diff-text');
      expect(mockGetGitDiff).toHaveBeenCalledWith(expect.any(Function), '/repo');
    });

    it('getFullGitDiff は git.getFullGitDiff に委譲する', async () => {
      await manager.getFullGitDiff('/repo');
      expect(mockGetFullGitDiff).toHaveBeenCalledWith(expect.any(Function), '/repo');
    });

    it('getDiff は git.getDiff に委譲する', async () => {
      const files = [{ filename: 'a.ts', status: 'modified', additions: 1, deletions: 0 }];
      mockGetDiff.mockResolvedValueOnce(files);
      const result = await manager.getDiff('/repo');
      expect(result).toBe(files);
      expect(mockGetDiff).toHaveBeenCalledWith(expect.any(Function), '/repo');
    });

    it('revertChanges は git.revertChanges に委譲する', async () => {
      mockRevertChanges.mockResolvedValueOnce(false);
      const result = await manager.revertChanges('/repo');
      expect(result).toBe(false);
      expect(mockRevertChanges).toHaveBeenCalledWith(expect.any(Function), '/repo');
    });
  });
});
