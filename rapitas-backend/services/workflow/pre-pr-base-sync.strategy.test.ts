/**
 * pre-pr-base-sync — type-based resolution wiring (task 1827)
 *
 * Fake git/resolver deps; real git behaviour lives in
 * conflict-resolution/resolve-strategies.git.test.ts.
 */
import { describe, expect, it, mock } from 'bun:test';
import { syncBaseIntoBranch, type BaseSyncDeps } from './pre-pr-base-sync';
import type { StrategyResult } from './conflict-resolution/resolve-strategies';

function build(strategy: StrategyResult | 'throw' | 'absent', auxOk = true, verifyOk = true) {
  const calls: string[][] = [];
  const order: string[] = [];
  const runGit: BaseSyncDeps['runGit'] = async (args) => {
    calls.push(args);
    if (args[0] === 'merge' && !args.includes('--abort')) throw new Error('CONFLICT');
    if (args[0] === 'diff' && args.includes('--diff-filter=U')) return 'svc/a.ts';
    if (args[0] === 'diff') return 'svc/x.ts';
    return '';
  };
  const resolveConflicts = mock(async () => (order.push('aux'), auxOk));
  const runVerify = mock(async () => verifyOk);
  const deps: BaseSyncDeps = {
    runGit,
    resolveConflicts,
    runVerify,
    runNode: async () => {},
    ...(strategy === 'absent'
      ? {}
      : {
          resolveByStrategy: async () => {
            order.push('strategy');
            if (strategy === 'throw') throw new Error('boom');
            return strategy;
          },
        }),
  };
  return { deps, calls, order, resolveConflicts, runVerify };
}
const run = (deps: BaseSyncDeps) =>
  syncBaseIntoBranch({ gitCwd: '/wt', baseBranch: 'develop', taskId: 1827, deps });

describe('syncBaseIntoBranch with strategy resolution', () => {
  it('resolved: skips the aux AI and the generic re-verification', async () => {
    const b = build({ status: 'resolved', strategy: 'moved_or_split', files: ['svc/a.ts'] });
    const r = await run(b.deps);
    expect(r.status).toBe('resolved');
    expect(b.resolveConflicts).not.toHaveBeenCalled();
    expect(b.runVerify).not.toHaveBeenCalled();
  });

  it.each([
    ['rolled_back', '解消前の状態へ戻しました'],
    ['rollback_failed', '巻き戻しを確認できませんでした'],
  ] as const)('%s: stops without the aux AI and says what happened', async (status, text) => {
    const b = build({ status, strategy: 'both_modified', files: ['svc/a.ts'], reason: 'v' });
    const r = await run(b.deps);
    expect(r.status).toBe('conflict_unresolved');
    expect(r.conflicts).toEqual(['svc/a.ts']);
    expect(r.detail).toContain(text);
    expect(b.resolveConflicts).not.toHaveBeenCalled();
    expect(b.calls.some((c) => c.includes('--abort'))).toBe(false);
  });

  it('not_applicable, a throwing strategy and no strategy fall through to the aux AI in order', async () => {
    for (const s of [
      { status: 'not_applicable', reason: 'x' } as StrategyResult,
      'throw' as const,
      'absent' as const,
    ]) {
      const b = build(s);
      const r = await run(b.deps);
      expect(r.status).toBe('resolved');
      expect(b.resolveConflicts).toHaveBeenCalledTimes(1);
      if (s !== 'absent') expect(b.order).toEqual(['strategy', 'aux']);
    }
  });

  it('keeps the aux-AI result when its re-verification fails', async () => {
    const b = build({ status: 'not_applicable', reason: 'x' }, true, false);
    const r = await run(b.deps);
    expect(r.status).toBe('reverify_failed');
    expect(b.calls.some((c) => c.includes('--abort'))).toBe(false); // nothing is rolled back
    expect(b.calls.some((c) => c[0] === 'reset')).toBe(false);
  });
});
