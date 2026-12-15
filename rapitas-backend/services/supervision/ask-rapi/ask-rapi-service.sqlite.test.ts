/**
 * ask-rapi-service.sqlite.test
 *
 * Task 1605 end to end on a real SQLite database. The implementer is a fake
 * that follows its instructions (POST, poll the GET, and write question.md
 * through `saveQuestion` unless answered). Shows that an answered question adds
 * no question file and no awaiting_question transition, and that every other
 * ending falls back to question.md. No server, no model.
 */
import { describe, expect, mock, test } from 'bun:test';
import { noop, question, reply, setupAskRapiDb } from './ask-rapi-service.fixture';
import type { RapiAnswerReply as Reply } from './ask-rapi-service';

const {
  db,
  startAsk,
  getAsk,
  activate,
  runningTask,
  deps,
  fakeImplementer,
  askRows,
  pauses,
  questionFiles,
} = await setupAskRapiDb('rapitas-ask-rapi-');

describe('ask-rapi end to end', () => {
  test('1 a delegated design choice is answered and the implementer continues in place', async () => {
    await activate();
    const { taskId, executionId } = await runningTask();
    const before = { pauses: await pauses(taskId), files: await questionFiles(taskId) };
    const { res, saveQuestion } = await fakeImplementer(taskId, question(), deps());
    expect(res).toMatchObject({
      status: 'answered',
      fallback: 'continue',
      answer: { selections: [{ questionId: 'Q1', selectedKey: 'A' }] },
    });
    expect(saveQuestion).toHaveBeenCalledTimes(0);
    expect(await pauses(taskId)).toBe(before.pauses);
    expect(await questionFiles(taskId)).toBe(before.files);
    expect((await db.task.findUnique({ where: { id: taskId } }))!.workflowStatus).toBe(
      'in_progress',
    );
    const [row] = await askRows(taskId);
    expect(row.status).toBe('executed');
    expect(row.args).toBe(JSON.stringify({ key: `ask:${res.askId}` }));
    expect(row.record).toMatchObject({
      kind: 'ask_rapi',
      outcome: 'answered',
      answeredBy: 'rapi',
      executionId,
      askIndex: 1,
      matchedRecommendation: true,
      answerText: 'A を選ぶ。根拠なし',
    });
    expect(row.record.questions[0].selectedKey).toBe('A');
  });

  test('2 a valid choice other than the recommendation is answered and marked', async () => {
    await activate();
    const { taskId } = await runningTask();
    const { res } = await fakeImplementer(
      taskId,
      question(),
      deps({ answer: async () => reply('B') }),
    );
    expect(res.status).toBe('answered');
    expect((await askRows(taskId))[0].record.matchedRecommendation).toBe(false);
  });

  test.each([
    ['a key outside the options', reply('Z'), 'answer_invalid_choice'],
    ['no choice for the question', reply('A', 'Q9'), 'answer_invalid_choice'],
    ['an empty answer', { outcome: 'answered', selections: [] } as Reply, 'answer_incomplete'],
  ])('3 %s is refused and goes to question.md', async (_n, r, why) => {
    await activate();
    const { taskId } = await runningTask();
    const { res, saveQuestion } = await fakeImplementer(
      taskId,
      question(),
      deps({ answer: async () => r }),
    );
    expect(res).toMatchObject({ status: 'refused', fallback: 'question_md', reason: why });
    expect(res.answer).toBeUndefined();
    expect(saveQuestion).toHaveBeenCalledTimes(1);
    expect((await askRows(taskId))[0]).toMatchObject({
      status: 'refused',
      record: { outcome: 'refused', reason: why },
    });
  });

  test.each([
    ['ラピ throws', async () => Promise.reject(Error('down'))],
    [
      'ラピ reports the model unavailable',
      async (): Promise<Reply> => ({
        outcome: 'escalate',
        reason: 'model_unavailable',
        selections: [],
      }),
    ],
  ])('4 %s: unavailable, the old question.md path, recorded', async (_n, answer) => {
    await activate();
    const { taskId } = await runningTask();
    const { res, saveQuestion } = await fakeImplementer(taskId, question(), deps({ answer }));
    expect(res).toMatchObject({
      status: 'unavailable',
      fallback: 'question_md',
      reason: 'model_unavailable',
    });
    expect(saveQuestion).toHaveBeenCalledTimes(1);
    expect((await askRows(taskId))[0].record.outcome).toBe('unavailable');
  });

  test.each([
    ['the kind is not listed', {}, question(), 'kind_disabled'],
    [
      'an excluded word',
      { active: true },
      question('古い行を削除するか決めたい。'),
      'irreversible',
    ],
    [
      'an option routed to the planner',
      { active: true },
      question().replace(
        '"label":"長い1回の要求"',
        '"label":"長い1回の要求","planImpact":"approach"',
      ),
      'revision_route',
    ],
  ])('5 %s: refused at once, ラピ never asked, recorded', async (_n, opt, content, why) => {
    if ((opt as { active?: boolean }).active) await activate();
    const { taskId } = await runningTask();
    const answer = mock(async () => reply());
    const { res, saveQuestion } = await fakeImplementer(taskId, content, deps({ answer }));
    expect(res).toMatchObject({ status: 'refused', reason: why, fallback: 'question_md' });
    expect(answer).toHaveBeenCalledTimes(0);
    expect(saveQuestion).toHaveBeenCalledTimes(1);
    expect((await askRows(taskId))[0].record).toMatchObject({ outcome: 'refused', reason: why });
  });

  test('6 no answer by the deadline times out, and a late answer changes nothing', async () => {
    await activate();
    const { taskId } = await runningTask();
    let deliver: (r: Reply) => void = noop;
    const late = new Promise<Reply>((r) => (deliver = r));
    const { res, saveQuestion } = await fakeImplementer(
      taskId,
      question(),
      deps({ answer: () => late, timeoutMs: 30 }),
    );
    expect(res).toMatchObject({
      status: 'timed_out',
      reason: 'deadline_passed',
      fallback: 'question_md',
    });
    expect(saveQuestion).toHaveBeenCalledTimes(1);
    deliver(reply());
    await new Promise((r) => setTimeout(r, 20));
    expect((await askRows(taskId))[0]).toMatchObject({
      status: 'refused',
      record: { outcome: 'timed_out' },
    });
    expect((await getAsk(taskId, res.askId, deps()))!.status).toBe('timed_out');
  });

  test('7 a pending row left past its deadline by a restart reads as timed_out', async () => {
    await activate();
    const { taskId } = await runningTask();
    const never = new Promise<Reply>(noop);
    const started = (await startAsk(
      taskId,
      question(),
      deps({ answer: () => never, timeoutMs: 60_000 }),
    ))!;
    expect(started.response.status).toBe('pending');
    const later = () => new Date(Date.now() + 120_000);
    const res = (await getAsk(taskId, started.response.askId, deps({ now: later })))!;
    expect(res).toMatchObject({ status: 'timed_out', reason: 'deadline_passed' });
    expect((await askRows(taskId))[0].status).toBe('refused');
  });

  test('a task that does not exist yields null (404)', async () => {
    expect(await startAsk(999_999, question(), deps())).toBeNull();
    expect(await getAsk(999_999, 'nope', deps())).toBeNull();
  });
});
