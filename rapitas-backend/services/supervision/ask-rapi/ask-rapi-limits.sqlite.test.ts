/**
 * ask-rapi-limits.sqlite.test
 *
 * Task 1605 on a real SQLite database: the question limit of one execution, the
 * duplicate receipt, the re-read before settling, a failed write at receipt, and
 * that the records stay apart from the demotion and the records of 1603.
 */
import { describe, expect, mock, test } from 'bun:test';
import { noop, question, reply, setupAskRapiDb } from './ask-rapi-service.fixture';
import type { AnswerRecord } from '../answer-records/answer-record-types';
import type { RapiAnswerReply as Reply } from './ask-rapi-service';

const { db, startAsk, activate, runningTask, deps, fakeImplementer, askRows, failAskInsert } =
  await setupAskRapiDb('rapitas-ask-limits-');
const { upsertAnswerRecords } = await import('../answer-records/answer-record-store');
const { readDelegatedAnswers } = await import('../delegation/delegation-demotion');

describe('ask-rapi limits and records', () => {
  test('8 the fourth question of one execution is refused without asking; a new execution counts afresh', async () => {
    await activate();
    const { taskId, sessionId } = await runningTask();
    const answer = mock(async () => reply());
    for (let i = 0; i < 3; i += 1)
      expect(
        (await fakeImplementer(taskId, question(`質問 ${i}`), deps({ answer }))).res.status,
      ).toBe('answered');
    const fourth = await fakeImplementer(taskId, question('質問 3'), deps({ answer }));
    expect(fourth.res).toMatchObject({ status: 'refused', reason: 'ask_limit_reached' });
    expect(answer).toHaveBeenCalledTimes(3);
    await db.agentExecution.updateMany({ data: { status: 'completed' } });
    await db.agentExecution.create({
      data: {
        sessionId,
        command: 'implement',
        status: 'running',
        startedAt: new Date(),
        createdAt: new Date(Date.now() + 1000),
      },
    });
    expect((await fakeImplementer(taskId, question('次の実行'), deps({ answer }))).res.status).toBe(
      'answered',
    );
  });

  test('8 two receipts at once at the limit: only one gets in', async () => {
    await activate();
    const { taskId } = await runningTask();
    const never = () => new Promise<Reply>(noop); // settles as timed_out after timeoutMs
    for (let i = 0; i < 2; i += 1)
      await startAsk(taskId, question(`前 ${i}`), deps({ answer: never }));
    let second: Promise<unknown> = Promise.resolve();
    const first = startAsk(
      taskId,
      question('同時 1'),
      deps({
        answer: never,
        hooks: {
          afterRead: async () => {
            second = startAsk(taskId, question('同時 2'), deps({ answer: never }));
          },
        },
      }),
    );
    await first;
    await second;
    const reasons = (await askRows(taskId)).map((r) => r.record.reason);
    expect(reasons.filter((r) => r === 'ask_limit_reached')).toHaveLength(1);
    expect(
      await db.assistantAction.count({
        where: { capabilityId: 'supervision.answer-record', status: 'proposed' },
      }),
    ).toBe(3);
  });

  test('9 the same body re-sent while pending returns the same ask and adds no row', async () => {
    await activate();
    const { taskId } = await runningTask();
    const never = () => new Promise<Reply>(noop); // settles as timed_out after timeoutMs
    const a = (await startAsk(taskId, question(), deps({ answer: never })))!;
    const b = (await startAsk(taskId, question(), deps({ answer: never })))!;
    expect(b.response.askId).toBe(a.response.askId);
    expect(await askRows(taskId)).toHaveLength(1);
  });

  test('10 excluded while ラピ thinks: refused with task_state_changed', async () => {
    await activate();
    const { taskId } = await runningTask();
    const answer = async () => {
      await db.task.update({ where: { id: taskId }, data: { autoRunExcluded: true } });
      return reply();
    };
    const { res } = await fakeImplementer(taskId, question(), deps({ answer }));
    expect(res).toMatchObject({ status: 'refused', reason: 'task_state_changed' });
  });

  test('11 a failed write at receipt: unavailable / record_failed, ラピ never asked', async () => {
    await activate();
    const { taskId } = await runningTask();
    await failAskInsert();
    const answer = mock(async () => reply());
    const { res, saveQuestion } = await fakeImplementer(taskId, question(), deps({ answer }));
    expect(res).toMatchObject({
      status: 'unavailable',
      reason: 'record_failed',
      fallback: 'question_md',
    });
    expect(answer).toHaveBeenCalledTimes(0);
    expect(saveQuestion).toHaveBeenCalledTimes(1);
  });

  test('12 answers stay out of the demotion: no delegated-answer row, state rows unchanged', async () => {
    await activate();
    const { taskId } = await runningTask();
    const states = await db.assistantAction.findMany({
      where: { capabilityId: 'supervision.delegation-state' },
    });
    await fakeImplementer(taskId, question(), deps());
    expect(
      await db.assistantAction.count({ where: { capabilityId: 'supervision.delegated-answer' } }),
    ).toBe(0);
    expect(
      await db.assistantAction.findMany({
        where: { capabilityId: 'supervision.delegation-state' },
      }),
    ).toEqual(states);
    const state = JSON.parse(states[0].resultJson!);
    expect(
      await readDelegatedAnswers(db as never, 'design_choice', state, new Date()),
    ).toHaveLength(0);
  });

  test('13 the answer records of 1603 saved for the same task leave the ask row alone', async () => {
    await activate();
    const { taskId } = await runningTask();
    await fakeImplementer(taskId, question(), deps());
    const before = await askRows(taskId);
    const record = {
      version: 1,
      key: 'answer:1',
      taskId,
      pauseTransitionId: null,
      answerTransitionIds: [1],
      answerCause: 'question_resolved',
      answeredAt: new Date().toISOString(),
      answeredBy: 'human',
      category: 'design_choice',
      questionKind: null,
      questions: null,
      answerText: null,
      reason: null,
      splitDeclined: false,
      revisionRequested: false,
      outcome: {
        reQuestioned: null,
        bounceCount: null,
        completed: null,
        observedAt: new Date().toISOString(),
      },
      unknownFields: [],
      unknownReasons: {},
    } as AnswerRecord;
    expect(await upsertAnswerRecords(db as never, [record])).toEqual({
      created: 1,
      updated: 0,
      failed: 0,
    });
    const after = await askRows(taskId);
    expect(after).toHaveLength(2);
    expect(after[0]).toEqual(before[0]);
  });
});
