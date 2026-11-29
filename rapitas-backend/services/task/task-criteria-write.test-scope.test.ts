/**
 * task-criteria-write.test-scope.test
 *
 * Rewriting a task's criteria saves the scoped wording in place of "all the
 * tests pass" (#1590), except for an undo, which restores what was there.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import {
  installSqliteJuryHarness,
  seedJudgeableTask,
} from '../workflow/jury-review-run.sqlite.test-helpers';

const { db, dispose } = installSqliteJuryHarness();
const { writeTaskCriteria } = await import('./task-criteria-write');

afterAll(dispose);

const SCOPED =
  '変更したファイルのテストと、変更したファイルを直接 import しているテストファイルのうち、変更前から落ちていないもの';
const ASKED = ['変更前に通っていたテストがすべて通る', 'すべてのテストが通る', '全テストが通る'];

const write = (taskId: number, over: Record<string, unknown>) =>
  writeTaskCriteria(db as unknown as Parameters<typeof writeTaskCriteria>[0], {
    taskId,
    next: { acceptanceCriteria: ASKED },
    actor: 'user:test',
    ...over,
  });

const storedCriteria = async (id: number): Promise<string[]> =>
  JSON.parse((await db.task.findUniqueOrThrow({ where: { id } })).acceptanceCriteria ?? '[]');

describe('writing criteria that ask for the whole suite', () => {
  test('each of the three phrasings is saved scoped, and a second write changes nothing', async () => {
    const taskId = await seedJudgeableTask(db);
    const first = await write(taskId, {});
    const expected = ASKED.map(() => `${SCOPED}が通る`);
    expect(await storedCriteria(taskId)).toEqual(expected);
    expect(first).toMatchObject({ ok: true, after: { acceptanceCriteria: expected } });

    const again = await write(taskId, { next: { acceptanceCriteria: expected } });
    expect(again).toMatchObject({ ok: true, changed: false });
  });

  test('keepWording saves the text as given (undo)', async () => {
    const taskId = await seedJudgeableTask(db);
    await write(taskId, { keepWording: true });
    expect(await storedCriteria(taskId)).toEqual(ASKED);
  });

  test('goals and constraints are saved as given', async () => {
    const taskId = await seedJudgeableTask(db);
    await write(taskId, { next: { goals: ['全テストが通る'], constraints: ['全テストが通る'] } });
    const row = await db.task.findUniqueOrThrow({ where: { id: taskId } });
    expect(row.goals).toBe(JSON.stringify(['全テストが通る']));
    expect(row.constraints).toBe(JSON.stringify(['全テストが通る']));
  });
});
