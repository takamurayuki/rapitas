/**
 * solo-drain.no-repo-change.test
 *
 * Task 1830 (the task-1704 incident): a running plan that changes nothing must
 * not refuse an any-scoped candidate or start its solo wait, and a candidate
 * that changes nothing never waits either. Run through the real selection.
 */
import { beforeEach, describe, expect, test } from 'bun:test';
import {
  ANY_FILE,
  OTHER_FILE,
  planOf,
  select,
  soloDb,
  task,
  waitRows,
} from './solo-drain.test-support';

const NO_CHANGE = `\`\`\`json:plan-declaration\n${JSON.stringify({
  version: 1,
  files: [],
  repositoryChanges: 'none',
})}\n\`\`\`\n`;

// The env overrides would replace the limits the fake settings give.
beforeEach(() => {
  delete process.env.AUTO_RUN_GLOBAL_MAX_CONCURRENCY;
  delete process.env.AUTO_RUN_THEME_MAX_CONCURRENCY;
});

const running = (plan: string | null) => task(7, { status: 'in-progress', plan });

describe('solo wait and a plan that changes nothing', () => {
  test.each([
    ['running task declares no change', NO_CHANGE, true, []],
    ['running task merely names no files', planOf(), false, ['started']],
    ['running task has no plan', null, false, ['started']],
  ])('%s', async (_name, plan, starts, rows) => {
    const db = soloDb({
      tasks: [running(plan), task(20, { plan: planOf(ANY_FILE) })],
      heads: { 1: 7 },
    });
    const result = await select(db, 1, 0);
    expect(result.found && result.taskId === 20).toBe(starts);
    expect(waitRows(db, 20)).toEqual(rows);
  });

  test('a candidate declaring no change does not wait, whatever its prose names', async () => {
    const db = soloDb({
      tasks: [
        running(planOf('rapitas-backend/services/running/running.ts')),
        task(20, { priority: 'low', plan: `調査対象: \`${ANY_FILE}\`\n\n${NO_CHANGE}` }),
        task(21, { priority: 'high', plan: planOf(OTHER_FILE) }),
      ],
      heads: { 1: 7 },
    });
    await select(db, 1, 0);
    expect(waitRows(db, 20)).toEqual([]);
  });
});
