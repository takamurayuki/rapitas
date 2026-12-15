/**
 * scope-deferral-log.test
 *
 * A candidate passed over because its plan files overlap an open auto-PR is recorded with the
 * PRs and the files, on the companion path as on the head path (2026-12-08: the stale PR #1785
 * kept 1781 from starting and no log line named either).
 */
import { beforeEach, describe, expect, test } from 'bun:test';
import { logScopeDeferrals } from './scope-deferral-log';
import type { ScopeOverlapContext } from './auto-run-selection-types';

const scope = (plans: Record<number, string[]>, fail = false): ScopeOverlapContext =>
  ({
    openPrFiles: ['src/a.ts', 'src/b.ts'],
    getPlanFiles: async (id: number) => {
      planReads += 1;
      if (fail) throw new Error('read failed');
      return plans[id] ?? [];
    },
  }) as unknown as ScopeOverlapContext;

let events: Array<Record<string, unknown>> = [];
let planReads = 0;

async function run(
  result: Parameters<typeof logScopeDeferrals>[1],
  context: ScopeOverlapContext | null | undefined,
  role: 'head' | 'companion' = 'companion',
) {
  await logScopeDeferrals(7, result, context, [2024, 1785], role, (_name, fields) =>
    events.push(fields),
  );
  return events;
}

beforeEach(() => {
  events = [];
  planReads = 0;
});

describe('logScopeDeferrals', () => {
  test('records each deferred candidate with the PRs, the files and the chosen task', async () => {
    await run(
      { found: true, taskId: 3, deferred: [1, 2] },
      scope({ 1: ['src/a.ts', 'src/x.ts'], 2: ['src/b.ts'] }),
    );
    expect(events).toEqual([
      expect.objectContaining({
        theme: 7,
        task: 1,
        cause: 'scope_overlap',
        role: 'companion',
        prNumbers: [2024, 1785],
        files: ['src/a.ts'],
        selected: 3,
      }),
      expect.objectContaining({ task: 2, files: ['src/b.ts'], selected: 3 }),
    ]);
  });

  // A refusal can be a reused one, which must not read plans again.
  test('records the deferred candidates when nothing was chosen, without reading plans', async () => {
    await run(
      { found: false, reason: 'all_overlap_deferred', deferred: [1] },
      scope({ 1: ['src/a.ts'] }),
      'head',
    );
    expect(events).toEqual([
      expect.objectContaining({ task: 1, role: 'head', selected: null, prNumbers: [2024, 1785] }),
    ]);
    expect(events[0]).not.toHaveProperty('files');
    expect(planReads).toBe(0);
  });

  test('a failed plan read still records the deferral, without files', async () => {
    await run({ found: true, taskId: 3, deferred: [1] }, scope({}, true));
    expect(events).toEqual([expect.objectContaining({ task: 1, files: [] })]);
  });

  test.each([
    ['no deferred list', { found: true as const, taskId: 3 }],
    ['an empty deferred list', { found: true as const, taskId: 3, deferred: [] }],
  ])('%s records nothing', async (_name, result) => {
    expect(await run(result, scope({}))).toEqual([]);
  });

  test('no scope context records nothing', async () => {
    expect(await run({ found: true, taskId: 3, deferred: [1] }, null)).toEqual([]);
  });
});
