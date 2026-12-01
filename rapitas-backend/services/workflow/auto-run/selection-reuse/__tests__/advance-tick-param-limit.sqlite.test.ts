/**
 * advance-tick-param-limit.sqlite.test
 *
 * Task 1683: with more finished tasks than SQLite's parameter limit, the
 * pre-task companion selection passed all their ids to the candidate query's
 * `notIn` and threw, so no companion was ever selected. The current reads answer.
 * Run on its own: bun's mock.module is process-global.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { db, resetHistory, seed, seedHistory } from './advance-tick-halving.sqlite.test-support';

const { selectCompanionTask } = await import('../../parallel/companion-selection');
const { resetSelectionReuse } = await import('../index');
const { configureTickReads, resetTickReads } = await import('../../tick-reads');

afterAll(() => {
  resetSelectionReuse();
  resetTickReads();
});

describe('完了タスク1,500件のテーマの同伴選定', () => {
  test('変更前の照会は引数の上限で失敗し、現在の照会は結果を返す', async () => {
    await resetHistory();
    const { themeId } = await seed.seedBusyTheme(40);
    await seedHistory(themeId);
    const select = () =>
      selectCompanionTask(db as never, themeId, 'priority', { enqueue: async () => {} });

    resetSelectionReuse();
    configureTickReads({ legacy: true });
    await expect(select()).rejects.toThrow('Query parameter limit exceeded');

    resetSelectionReuse();
    configureTickReads({ legacy: false });
    expect(await select()).toMatchObject({ selected: null, reason: 'parallel_conflict' });
  }, 300_000);
});
