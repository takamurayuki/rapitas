/**
 * selection-reuse.interleave.sqlite.test
 *
 * Task 1673, the interleavings of plan.md "状態と割り込み" on a real SQLite
 * database, driven through selectWithReuse directly so the order is exact:
 * two selections of the same theme and role saving one after the other, and
 * a stored entry replaced while its working-tree re-check is still waiting.
 * Run on its own: bun's mock.module is process-global.
 */
import { beforeEach, describe, expect, test } from 'bun:test';
import { db } from './selection-reuse.sqlite.test-support';
import {
  resetDatabase,
  seedSettings,
  seedTask,
  seedTheme,
} from './selection-reuse.sqlite.seed.test-support';

const { selectWithReuse, configureSelectionReuse, resetSelectionReuse, WORKTREE_RECHECK_MS } =
  await import('../index');
const { noOpponentReuseContext } = await import('../selection-reuse-types');
type Result = import('../../auto-run-selection-types').SelectionResult;
type Context = import('../selection-reuse-types').FilterReuseContext;

let clock = 1_000_000;
let themeId = 0;
let candidate = 0;

const refusal = (taskId: number, detail: string): Result => ({
  found: false,
  reason: 'parallel_conflict',
  rejected: [{ taskId, reason: 'file_overlap', detail }],
});

const input = () => ({
  themeId,
  role: 'companion' as const,
  order: 'priority' as const,
  skipIds: [],
  globalActive: 2,
  successRate: null,
  opponents: [],
  cwd: null,
  scope: undefined,
});

/** One selection whose judgement is `run`, counted. */
function select(run: () => Promise<Result>, context: Context = noOpponentReuseContext()) {
  let ran = 0;
  const promise = selectWithReuse(db as never, {
    input: input(),
    context,
    run: () => {
      ran++;
      return run();
    },
  });
  return { promise, ran: () => ran };
}

/** Wait (bounded) until `done` holds: the other selection reached its judgement or re-check. */
async function until(done: () => boolean): Promise<void> {
  for (let i = 0; i < 500 && !done(); i++) await Bun.sleep(10);
  expect(done()).toBe(true);
}

function gate(): { wait: Promise<void>; open: () => void } {
  let open = () => {};
  const wait = new Promise<void>((resolve) => (open = resolve));
  return { wait, open };
}

beforeEach(async () => {
  await resetDatabase();
  resetSelectionReuse();
  clock = 1_000_000;
  configureSelectionReuse({ now: () => clock });
  await seedSettings(3, 3);
  themeId = await seedTheme();
  candidate = await seedTask(themeId);
});

describe('同じテーマと役割の選定が重なる', () => {
  test('入力が変わる前に始めた判定は、後から保存された新しい入力の結果を上書きしない', async () => {
    const g = gate();
    const old = select(async () => {
      await g.wait;
      return refusal(candidate, 'old');
    });
    // Let `old` read its fingerprint and start judging, then change an input and judge again.
    await until(() => old.ran() === 1);
    await db.task.update({ where: { id: candidate }, data: { priority: 'high' } });
    const fresh = await select(async () => refusal(candidate, 'new')).promise;
    g.open();
    expect(await old.promise).toEqual(refusal(candidate, 'old'));
    expect(fresh).toEqual(refusal(candidate, 'new'));

    const next = select(async () => refusal(candidate, 'judged again'));
    expect(await next.promise).toEqual(refusal(candidate, 'new'));
    expect(next.ran()).toBe(0);
  });

  test('同じ入力で2つが順に保存したら、後に保存した結果を使い回す', async () => {
    const g = gate();
    const first = select(async () => {
      await g.wait;
      return refusal(candidate, 'first');
    });
    await until(() => first.ran() === 1);
    await select(async () => refusal(candidate, 'second')).promise;
    g.open();
    await first.promise;

    const next = select(async () => refusal(candidate, 'judged again'));
    expect(await next.promise).toEqual(refusal(candidate, 'first'));
    expect(next.ran()).toBe(0);
  });
});

describe('作業ツリーの再確認の最中に保存が置き換わる', () => {
  test('待っていた再確認は新しいエントリを書き換えず、次の選定は新しい結果を返す', async () => {
    const g = gate();
    let rechecks = 0;
    const context: Context = {
      ...noOpponentReuseContext(),
      facts: {
        ...noOpponentReuseContext().facts,
        imports: [{ cwd: 'repo', a: ['a.ts'], b: ['b.ts'], related: false }],
      },
      recheckImport: async () => {
        rechecks++;
        await g.wait;
        return false;
      },
    };
    await select(async () => refusal(candidate, 'stored'), context).promise;

    clock += WORKTREE_RECHECK_MS + 1_000;
    const waiting = select(async () => refusal(candidate, 'unexpected'), context);
    await until(() => rechecks === 1);

    // Meanwhile an input changes and another selection stores a new entry.
    await db.task.update({ where: { id: candidate }, data: { priority: 'high' } });
    await select(async () => refusal(candidate, 'replacement')).promise;
    g.open();
    expect(await waiting.promise).toEqual(refusal(candidate, 'stored'));
    expect(waiting.ran()).toBe(0);

    // The new entry is still there, untouched: no re-check (it is fresh), no judgement.
    const next = select(async () => refusal(candidate, 'judged again'));
    expect(await next.promise).toEqual(refusal(candidate, 'replacement'));
    expect(next.ran()).toBe(0);
    expect(rechecks).toBe(1);
  });
});
