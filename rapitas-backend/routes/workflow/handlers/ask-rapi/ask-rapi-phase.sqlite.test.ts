/**
 * ask-rapi-phase.sqlite.test
 *
 * Task 2131: who may ask ラピ mid-run, judged through the POST handler on a real
 * SQLite database. While the implementer runs, the task is still `plan_approved`
 * or `research_done`, so the role of the running session decides, not the status
 * alone. Each case places the status and the role itself.
 */
import { describe, expect, mock, test } from 'bun:test';
import {
  question,
  reply,
  setupAskRapiDb,
} from '../../../../services/supervision/ask-rapi/ask-rapi-service.fixture';
import type {
  AskRapiDeps,
  AskResponse,
} from '../../../../services/supervision/ask-rapi/ask-rapi-service';

const { db, activate, runningTask, deps } = await setupAskRapiDb('rapitas-ask-rapi-phase-');
// After the mocks of the fixture: the handler creates its logger when loaded.
const { handleAskRapi, handleAskRapiStatus } = await import('./ask-rapi-handler');

const IMPLEMENTER = 'workflow-implementer';
const STATUSES = ['plan_approved', 'research_done', 'in_progress'];

/** A running execution with the given task status and session role. */
async function placed(workflowStatus: string, mode: string | null) {
  const ids = await runningTask();
  await db.task.update({ where: { id: ids.taskId }, data: { workflowStatus } });
  await db.agentSession.update({ where: { id: ids.sessionId }, data: { mode } });
  return ids;
}

/** POST the question, then GET until it is settled. */
async function ask(taskId: number, d: AskRapiDeps): Promise<AskResponse> {
  const set = {};
  let res = (await handleAskRapi(
    { params: { taskId: String(taskId) }, body: { question: question() }, set },
    d,
  )) as AskResponse;
  for (let i = 0; i < 300 && res.status === 'pending'; i += 1) {
    await Bun.sleep(20);
    res = (await handleAskRapiStatus(
      { params: { taskId: String(taskId), askId: res.askId }, set },
      d,
    )) as AskResponse;
  }
  return res;
}

/** Ask once from a placed task, with ラピ counted. */
async function askFrom(taskId: number) {
  const answer = mock(async () => reply());
  return { res: await ask(taskId, deps({ answer })), answer };
}

describe('ask-rapi: the running implementer asks', () => {
  test.each([
    ['場面1: plan_approved の実装中の質問に回答が届く', 'plan_approved'],
    ['場面2: research_done の実装中の質問に回答が届く', 'research_done'],
    ['場面3: in_progress の実装中は今と同じく受け付ける', 'in_progress'],
  ])('%s', async (_name, status) => {
    await activate();
    const { taskId } = await placed(status, IMPLEMENTER);
    const { res, answer } = await askFrom(taskId);
    expect(res).toMatchObject({ status: 'answered', fallback: 'continue' });
    expect(answer).toHaveBeenCalledTimes(1);
  });

  test('場面4: 実装役でない担当は断る', async () => {
    await activate();
    const roles = ['researcher', 'planner', 'verifier', 'auto_verifier'];
    for (const status of STATUSES) {
      for (const role of roles) {
        const { taskId } = await placed(status, `workflow-${role}`);
        const { res, answer } = await askFrom(taskId);
        expect([status, role, res.reason]).toEqual([status, role, 'not_implementer_phase']);
        expect(answer).toHaveBeenCalledTimes(0);
      }
    }
  });

  test('場面5: 実行中の担当が居なければ断る', async () => {
    await activate();
    for (const status of STATUSES) {
      const finished = await placed(status, IMPLEMENTER);
      await db.agentExecution.update({
        where: { id: finished.executionId },
        data: { status: 'completed' },
      });
      const never = await placed(status, IMPLEMENTER);
      await db.agentExecution.delete({ where: { id: never.executionId } });
      for (const { taskId } of [finished, never]) {
        const { res, answer } = await askFrom(taskId);
        expect([status, res.reason]).toEqual([status, 'no_running_execution']);
        expect(answer).toHaveBeenCalledTimes(0);
      }
    }
  });

  test('役割が無い実行中の担当は断る', async () => {
    await activate();
    const { taskId } = await placed('in_progress', null);
    const { res, answer } = await askFrom(taskId);
    expect(res).toMatchObject({ status: 'refused', reason: 'not_implementer_phase' });
    expect(answer).toHaveBeenCalledTimes(0);
  });

  test('回答を待つ間に役割が変われば渡さない', async () => {
    await activate();
    const { taskId, sessionId } = await placed('plan_approved', IMPLEMENTER);
    const answer = mock(async () => {
      await db.agentSession.update({
        where: { id: sessionId },
        data: { mode: 'workflow-verifier' },
      });
      return reply();
    });
    const res = await ask(taskId, deps({ answer }));
    expect(answer).toHaveBeenCalledTimes(1);
    expect(res).toMatchObject({ status: 'refused', reason: 'task_state_changed' });
    expect(res.answer).toBeUndefined();
  });
});
