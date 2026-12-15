/**
 * pre-pr-base-sync-generated.test.ts
 *
 * Tests that base-sync conflicts in the generated messages JSON are settled by
 * regeneration instead of being sent to the size-bounded aux resolver. All git
 * and node calls are injected stubs.
 */
import { describe, it, expect, mock } from 'bun:test';
import { settleGeneratedConflicts, GENERATED_MESSAGE_FILES } from './pre-pr-base-sync-generated';
import { syncBaseIntoBranch, type BaseSyncDeps } from './pre-pr-base-sync';

const [JA, EN] = GENERATED_MESSAGE_FILES;
const TS = 'rapitas-backend/services/a.ts';

/** Git stub: the first merge stops on the given conflicts; everything else succeeds. */
function makeGit(conflicts: string[]) {
  const calls: string[][] = [];
  const runGit: BaseSyncDeps['runGit'] = async (args) => {
    calls.push(args);
    if (args[0] === 'merge' && args[1]?.startsWith('origin/')) throw new Error('CONFLICT');
    if (args[0] === 'diff' && args.includes('--diff-filter=U')) return conflicts.join('\n');
    if (args[0] === 'diff') return 'x.ts';
    return '';
  };
  return { runGit, calls };
}

const isContinue = (args: string[]) => args.includes('merge') && args.includes('--continue');

describe('settleGeneratedConflicts', () => {
  it('regenerates, stages and concludes the merge when only generated files conflict', async () => {
    const { runGit, calls } = makeGit([]);
    const runNode = mock().mockResolvedValue(undefined);
    const remaining = await settleGeneratedConflicts({
      gitCwd: '/wt',
      conflicts: [JA, EN],
      runGit,
      runNode,
    });
    expect(remaining).toEqual([]);
    expect(runNode).toHaveBeenCalledWith(['rapitas-frontend/scripts/generate-messages.mjs'], '/wt');
    expect(calls).toContainEqual(['add', '--', JA, EN]);
    expect(calls.some(isContinue)).toBe(true);
  });

  it('returns only the hand-written conflicts and leaves the merge open for them', async () => {
    const { runGit, calls } = makeGit([]);
    const remaining = await settleGeneratedConflicts({
      gitCwd: '/wt',
      conflicts: [TS, JA.replace(/\//g, '\\')],
      runGit,
      runNode: mock().mockResolvedValue(undefined),
    });
    expect(remaining).toEqual([TS]);
    expect(calls.some(isContinue)).toBe(false);
  });

  it('does not regenerate while a fragment is still in conflict', async () => {
    const { runGit } = makeGit([]);
    const runNode = mock().mockResolvedValue(undefined);
    const conflicts = [JA, 'rapitas-frontend/messages/fragments/ja/26-notification.json'];
    const remaining = await settleGeneratedConflicts({ gitCwd: '/wt', conflicts, runGit, runNode });
    expect(remaining).toEqual(conflicts);
    expect(runNode).not.toHaveBeenCalled();
  });

  it('leaves the conflicts untouched when the generator fails', async () => {
    const { runGit, calls } = makeGit([]);
    const remaining = await settleGeneratedConflicts({
      gitCwd: '/wt',
      conflicts: [JA, EN],
      runGit,
      runNode: mock().mockRejectedValue(new Error('duplicate key')),
    });
    expect(remaining).toEqual([JA, EN]);
    expect(calls.some(isContinue)).toBe(false);
  });
});

describe('syncBaseIntoBranch with generated-file conflicts', () => {
  it('resolves a merge whose only conflicts are generated files without the aux resolver', async () => {
    const { runGit } = makeGit([JA, EN]);
    const resolveConflicts = mock().mockResolvedValue(false);
    const result = await syncBaseIntoBranch({
      gitCwd: '/wt',
      baseBranch: 'develop',
      taskId: 1654,
      deps: {
        runGit,
        resolveConflicts,
        runVerify: mock().mockResolvedValue(true),
        runNode: mock().mockResolvedValue(undefined),
      },
    });
    expect(result.status).toBe('resolved');
    expect(resolveConflicts).not.toHaveBeenCalled();
  });

  it('sends only the hand-written conflicts to the aux resolver', async () => {
    const { runGit } = makeGit([TS, JA, EN]);
    const resolveConflicts = mock().mockResolvedValue(true);
    const result = await syncBaseIntoBranch({
      gitCwd: '/wt',
      baseBranch: 'develop',
      taskId: 1654,
      deps: {
        runGit,
        resolveConflicts,
        runVerify: mock().mockResolvedValue(true),
        runNode: mock().mockResolvedValue(undefined),
      },
    });
    expect(result.status).toBe('resolved');
    expect(resolveConflicts).toHaveBeenCalledTimes(1);
    expect(resolveConflicts.mock.calls[0][0].conflicts).toEqual([TS]);
  });
});
