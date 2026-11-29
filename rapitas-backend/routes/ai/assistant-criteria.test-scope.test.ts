/**
 * assistant-criteria.test-scope.test
 *
 * ラピ's criteria change over HTTP (#1590): the card shows the scoped wording
 * that will be saved, and undo restores the original text unchanged.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import {
  installSqliteJuryHarness,
  seedJudgeableTask,
} from '../../services/workflow/jury-review-run.sqlite.test-helpers';

const { db, dispose } = installSqliteJuryHarness();
const { Elysia } = await import('elysia');
const { assistantCriteriaRoutes } = await import('./assistant-criteria.routes');

afterAll(dispose);

const app = new Elysia().use(assistantCriteriaRoutes);

async function post(path: string, body: unknown) {
  const res = await app.handle(
    new Request(`http://localhost${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  );
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

const SCOPED =
  '変更したファイルのテストと、変更したファイルを直接 import しているテストファイルのうち、変更前から落ちていないもの';

describe('draft → confirm → undo with a whole-suite phrasing', () => {
  test('the draft and the save are scoped; the undo restores the original', async () => {
    const original = ['すべてのテストが通る'];
    const taskId = await seedJudgeableTask(db, {
      acceptanceCriteria: JSON.stringify(original),
    });
    const body = { taskId, acceptanceCriteria: ['全テストが通る'], reason: '言い直す' };
    const stored = async () =>
      (await db.task.findUniqueOrThrow({ where: { id: taskId } })).acceptanceCriteria;

    const d = await post('/assistant/criteria-draft', body);
    const draft = d.body.draft as { criteriaRevision: string; after: Record<string, string[]> };
    expect(draft.after.acceptanceCriteria).toEqual([`${SCOPED}が通る`]);

    const done = await post('/assistant/task-criteria', {
      ...body,
      confirmed: true,
      expectedCriteriaRevision: draft.criteriaRevision,
    });
    expect(done.status).toBe(200);
    expect(await stored()).toBe(JSON.stringify([`${SCOPED}が通る`]));

    const undo = await post('/assistant/task-criteria/revert', { actionId: done.body.actionId });
    expect(undo.status).toBe(200);
    expect(await stored()).toBe(JSON.stringify(original));
  });
});
