/**
 * ask-rapi-races.sqlite.test
 *
 * Task 1605 under interruptions and failures, on a real SQLite database: a
 * failed state read, a failed settling write, an answer racing the GET's expiry,
 * two receipts of one body at once, and a receipt racing the answer records of
 * 1603. The order is fixed with manual gates, never with sleeps.
 */
import { describe, expect, mock, test } from 'bun:test';
import { answerRecordOf, question, reply, setupAskRapiDb } from './ask-rapi-service.fixture';
import type { AskRapiDb, RapiAnswerReply as Reply } from './ask-rapi-service';

const {
  db,
  askDb,
  startAsk,
  getAsk,
  activate,
  runningTask,
  deps,
  fakeImplementer,
  askRows,
  failAskInsert,
} = await setupAskRapiDb('rapitas-ask-races-');
const { upsertAnswerRecords } = await import('../answer-records/answer-record-store');

/** The real client with some members replaced. */
const wrapDb = (over: Partial<AskRapiDb>): AskRapiDb => ({
  task: askDb.task,
  themeAutoRun: askDb.themeAutoRun,
  agentExecution: askDb.agentExecution,
  workflowTransition: askDb.workflowTransition,
  assistantAction: askDb.assistantAction,
  $transaction: (fn) => askDb.$transaction(fn),
  ...over,
});
const unreadableTask = () =>
  wrapDb({ task: { findUnique: async () => Promise.reject(Error('down')) } });

/** A door a test opens by hand. */
function gate<T = void>() {
  let open!: (value: T) => void;
  const wait = new Promise<T>((r) => (open = r));
  return { wait, open };
}

/** A clock past every deadline of this file. */
const later = () => new Date(Date.now() + 600_000);

describe('ask-rapi interruptions and races', () => {
  test('R1 an unreadable task state: refused and recorded, ラピ never asked', async () => {
    await activate();
    const { taskId } = await runningTask();
    const answer = mock(async () => reply());
    const { res, saveQuestion } = await fakeImplementer(
      taskId,
      question(),
      deps({ db: unreadableTask(), answer }),
    );
    expect(res).toMatchObject({
      status: 'refused',
      reason: 'state_unreadable',
      fallback: 'question_md',
    });
    expect(res.answer).toBeUndefined();
    expect(answer).toHaveBeenCalledTimes(0);
    expect(saveQuestion).toHaveBeenCalledTimes(1);
    const rows = await askRows(taskId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      status: 'refused',
      record: { outcome: 'refused', reason: 'state_unreadable', executionId: null, askIndex: 1 },
    });
    expect((await getAsk(taskId, res.askId, deps()))!.reason).toBe('state_unreadable');
  });

  test('R1b an unreadable state that cannot be recorded either: unavailable / record_failed', async () => {
    await activate();
    const { taskId } = await runningTask();
    await failAskInsert();
    const answer = mock(async () => reply());
    const { res, saveQuestion } = await fakeImplementer(
      taskId,
      question(),
      deps({ db: unreadableTask(), answer }),
    );
    expect(res).toMatchObject({
      status: 'unavailable',
      reason: 'record_failed',
      fallback: 'question_md',
    });
    expect(res.answer).toBeUndefined();
    expect(answer).toHaveBeenCalledTimes(0);
    expect(saveQuestion).toHaveBeenCalledTimes(1);
    expect(await askRows(taskId)).toHaveLength(0);
  });

  test('R2 the re-read before settling fails: task_state_changed, no answer', async () => {
    await activate();
    const { taskId } = await runningTask();
    let reads = 0;
    const failing = wrapDb({
      agentExecution: {
        findFirst: async (args) => {
          reads += 1;
          if (reads === 2) throw Error('down');
          return askDb.agentExecution.findFirst(args);
        },
      },
    });
    const { res, saveQuestion } = await fakeImplementer(taskId, question(), deps({ db: failing }));
    expect(reads).toBe(2);
    expect(res).toMatchObject({
      status: 'refused',
      reason: 'task_state_changed',
      fallback: 'question_md',
    });
    expect(res.answer).toBeUndefined();
    expect(saveQuestion).toHaveBeenCalledTimes(1);
  });

  test('R3 a failed settling write leaves the row pending until the deadline times it out', async () => {
    await activate();
    const { taskId } = await runningTask();
    let writes = 0;
    const failing = wrapDb({
      assistantAction: {
        findMany: (args) => askDb.assistantAction.findMany(args),
        updateMany: async (args) => {
          writes += 1;
          if (writes === 1) throw Error('down');
          return askDb.assistantAction.updateMany(args);
        },
      },
    });
    const started = (await startAsk(taskId, question(), deps({ db: failing })))!;
    await started.settled;
    expect(writes).toBe(1);
    expect((await askRows(taskId))[0].status).toBe('proposed');
    const before = (await getAsk(taskId, started.response.askId, deps()))!;
    expect(before.status).toBe('pending');
    expect(before.answer).toBeUndefined();
    const after = (await getAsk(taskId, started.response.askId, deps({ now: later })))!;
    expect(after).toMatchObject({ status: 'timed_out', fallback: 'question_md' });
    expect(after.answer).toBeUndefined();
  });

  test('R4 the GET expires the ask first: the answer write that follows changes nothing', async () => {
    await activate();
    const { taskId } = await runningTask();
    const reached = gate();
    const door = gate();
    const counts: number[] = [];
    let writes = 0;
    const held = wrapDb({
      assistantAction: {
        findMany: (args) => askDb.assistantAction.findMany(args),
        updateMany: async (args) => {
          writes += 1;
          if (writes === 1) {
            reached.open();
            await door.wait;
          }
          const result = await askDb.assistantAction.updateMany(args);
          counts.push(result.count);
          return result;
        },
      },
    });
    const started = (await startAsk(taskId, question(), deps({ db: held })))!;
    const { askId } = started.response;
    try {
      await reached.wait;
      const expired = (await getAsk(taskId, askId, deps({ now: later })))!;
      expect(expired.status).toBe('timed_out');
      expect(expired.answer).toBeUndefined();
    } finally {
      door.open();
    }
    await started.settled;
    expect(counts).toEqual([0]);
    for (const d of [deps(), deps({ now: later })]) {
      const res = (await getAsk(taskId, askId, d))!;
      expect(res).toMatchObject({ status: 'timed_out', fallback: 'question_md' });
      expect(res.answer).toBeUndefined();
    }
    const rows = await askRows(taskId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: 'refused', record: { outcome: 'timed_out' } });
  });

  test('R5 an answer settled first stays answered when read past its deadline', async () => {
    await activate();
    const { taskId } = await runningTask();
    const started = (await startAsk(taskId, question(), deps()))!;
    await started.settled;
    const res = (await getAsk(taskId, started.response.askId, deps({ now: later })))!;
    expect(res.status).toBe('answered');
    const [row] = await askRows(taskId);
    expect(row.status).toBe('executed');
    expect(res.answer!.selections).toEqual([
      { questionId: row.record.questions[0].id, selectedKey: row.record.questions[0].selectedKey },
    ]);
  });

  test('R6 the same body received twice at once: one row, one ask, ラピ asked once', async () => {
    await activate();
    const { taskId } = await runningTask();
    const reached = gate();
    const door = gate();
    const thought = gate<Reply>();
    // Held open so the row is still pending when the second receipt reads it.
    const answer = mock(() => thought.wait);
    const first = startAsk(
      taskId,
      question(),
      deps({
        answer,
        hooks: {
          afterRead: async () => {
            reached.open();
            await door.wait;
          },
        },
      }),
    );
    let second: ReturnType<typeof startAsk>;
    try {
      await reached.wait;
      second = startAsk(taskId, question(), deps({ answer }));
    } finally {
      door.open();
    }
    const [a, b] = [(await first)!, (await second)!];
    thought.open(reply());
    await Promise.all([a.settled, b.settled]);
    expect(b.response.askId).toBe(a.response.askId);
    expect(await askRows(taskId)).toHaveLength(1);
    expect(answer).toHaveBeenCalledTimes(1);
  });

  test('R7 a receipt and a shadow record written at once: both rows remain', async () => {
    await activate();
    const { taskId } = await runningTask();
    const reached = gate();
    const door = gate();
    const first = startAsk(
      taskId,
      question(),
      deps({
        hooks: {
          afterRead: async () => {
            reached.open();
            await door.wait;
          },
        },
      }),
    );
    let upsert: ReturnType<typeof upsertAnswerRecords>;
    try {
      await reached.wait;
      upsert = upsertAnswerRecords(db as never, [answerRecordOf(taskId)]);
    } finally {
      door.open();
    }
    const started = (await first)!;
    expect(await upsert).toEqual({ created: 1, updated: 0, failed: 0 });
    await started.settled;
    const rows = await askRows(taskId);
    expect(rows.map((r) => r.args).sort()).toEqual(
      [
        JSON.stringify({ key: 'answer:1' }),
        JSON.stringify({ key: `ask:${started.response.askId}` }),
      ].sort(),
    );
  });
});
