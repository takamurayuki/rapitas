/**
 * ci-repair-push-step — strategy resolution of a conflicted remote-head merge (task 1827)
 *
 * Fake git/push deps; the real git behaviour of the strategies is covered by
 * conflict-resolution/resolve-strategies.git.test.ts.
 */
import { describe, expect, test } from 'bun:test';
import { pushToPrBranch } from './ci-repair-push-step';
import type { CiRepairPublishDeps } from './ci-repair-publish';
import type { StrategyResult } from '../conflict-resolution/resolve-strategies';

const SHA = 'a'.repeat(40);
const target = { taskId: 1, cwd: '/wt', branch: 'feat', remoteRef: 'origin/feat' };

function setup(opts: {
  resolve?: StrategyResult | 'throw' | 'absent';
  cancelAfterMerge?: boolean;
}) {
  const calls: string[] = [];
  let pushes = 0;
  let cancelChecks = 0;
  const deps = {
    isCancelled: async () => {
      cancelChecks += 1;
      return !!opts.cancelAfterMerge && cancelChecks >= 2;
    },
    push: async () => {
      pushes += 1;
      return pushes === 1
        ? { success: false, error: 'rejected: non-fast-forward' }
        : { success: true };
    },
    git: async (args: string[]) => {
      calls.push(args[0] === 'merge' ? args.slice(0, 2).join(' ') : args[0]);
      if (args[0] === 'merge' && args[1] !== '--abort') throw new Error('CONFLICT');
      return args[0] === 'rev-parse' ? SHA : '';
    },
    ...(opts.resolve === 'absent'
      ? {}
      : {
          resolveConflicts: async () => {
            calls.push('resolveConflicts');
            if (opts.resolve === 'throw') throw new Error('boom');
            return opts.resolve ?? { status: 'not_applicable', reason: 'x' };
          },
        }),
  } as unknown as CiRepairPublishDeps;
  return { deps, calls, pushes: () => pushes };
}

describe('pushToPrBranch with a conflicted remote-head merge', () => {
  test('a resolved merge is pushed again and the round proceeds', async () => {
    const s = setup({
      resolve: { status: 'resolved', strategy: 'both_modified', files: ['a.test.ts'] },
    });
    const r = await pushToPrBranch(s.deps, target);
    expect(r.ok).toBe(true);
    expect(s.pushes()).toBe(2);
    expect(s.calls.indexOf('resolveConflicts')).toBeGreaterThan(-1);
  });

  test.each(['rolled_back', 'rollback_failed'] as const)(
    'a %s resolution ends as push_rejected / merge conflict',
    async (status) => {
      const s = setup({
        resolve: { status, strategy: 'both_modified', files: ['a.test.ts'], reason: 'v' },
      });
      const r = await pushToPrBranch(s.deps, target);
      expect(r).toEqual({ ok: false, outcome: 'push_rejected', reason: 'merge conflict' });
      expect(s.pushes()).toBe(1);
      expect(s.calls).toContain('merge --abort');
    },
  );

  test('not_applicable, a throwing resolver and no resolver all abort the merge as before', async () => {
    for (const resolve of [
      { status: 'not_applicable', reason: 'x' } as StrategyResult,
      'throw' as const,
      'absent' as const,
    ]) {
      const s = setup({ resolve });
      const r = await pushToPrBranch(s.deps, target);
      expect(r).toEqual({ ok: false, outcome: 'push_rejected', reason: 'merge conflict' });
      expect(s.calls).toContain('merge --abort');
    }
  });

  test('does not push when cancelled after resolution', async () => {
    const s = setup({
      resolve: { status: 'resolved', strategy: 'moved_or_split', files: ['a.ts'] },
      cancelAfterMerge: true,
    });
    const r = await pushToPrBranch(s.deps, target);
    expect(r).toEqual({ ok: false, outcome: 'canceled' });
    expect(s.pushes()).toBe(1);
  });
});
