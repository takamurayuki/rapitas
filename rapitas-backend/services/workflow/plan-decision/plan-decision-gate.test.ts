/**
 * plan-decision-gate.test
 *
 * What gets recorded and reused, and how interruptions between the judgement
 * and the write are refused.
 */
import { describe, test, expect, mock, beforeEach } from 'bun:test';
import { aiClientStub } from '../../../tests/helpers/ai-client-stub';
import { createFakeDb, DECISION_QUOTE } from './plan-decision-test-db';

const db = createFakeDb();
const noop = () => {};
const logger = { info: noop, warn: noop, error: noop, debug: noop };
mock.module('../../../config/logger', () => ({ createLogger: () => logger, logger }));
mock.module('../../../config/database', () => ({ prisma: db.prisma }));

const PLAN_QUOTE = 'runner は状態を読むだけにする';
const CONFLICT = JSON.stringify({
  conflicts: [
    {
      decisionId: 'D1',
      decisionQuote: DECISION_QUOTE,
      planQuote: PLAN_QUOTE,
      kind: 'different_approach',
      reason: 'r',
    },
  ],
});
let reply: () => Promise<string> = async () => '{"conflicts": []}';
const sendAIMessage = mock(async () => ({ content: await reply(), tokensUsed: 1 }));
mock.module('../../../utils/ai-client', () => aiClientStub({ sendAIMessage }));

const writeWorkflowFile = mock(async (_t: number, _f: string, content: string) => content);
mock.module('../workflow-file-utils', () => ({
  readWorkflowFile: async () => null,
  writeWorkflowFile,
}));
mock.module('../../communication/notification-service', () => ({
  notifyIntakeQuestionPending: async () => {
    throw new Error('notify failed');
  },
}));

const { evaluatePlanDecisions } = await import('./plan-decision-gate');
const { raiseDecisionQuestion } = await import('./plan-decision-question');

const rows = (cause: string) => db.state.transitions.filter((t) => t.cause === cause);
const snapshot = () => ({ updatedAt: db.state.task.updatedAt as Date });

async function blocked() {
  const evaluation = await evaluatePlanDecisions(1);
  if (evaluation.status !== 'conflict' && evaluation.status !== 'unjudged') {
    throw new Error(`expected a blocking evaluation, got ${evaluation.status}`);
  }
  return evaluation;
}

beforeEach(() => {
  db.reset();
  db.state.plan = `# 計画\n${PLAN_QUOTE}\n`;
  reply = async () => '{"conflicts": []}';
  sendAIMessage.mockClear();
  writeWorkflowFile.mockClear();
});

describe('evaluatePlanDecisions', () => {
  test.each(['plan', 'decision'])(
    '保存失敗後に%sが変わったら古い一致判定で承認しない',
    async (changed) => {
      const create = db.prisma.workflowTransition.create;
      db.prisma.workflowTransition.create = async () => {
        throw new Error('判定保存失敗');
      };
      try {
        expect(await evaluatePlanDecisions(1)).toEqual({ status: 'hold' });
      } finally {
        db.prisma.workflowTransition.create = create;
      }
      if (changed === 'plan') db.state.plan += '\n変更された計画';
      else db.state.task.description += '\n\n## 決定事項\n- 追加の決定';
      reply = async () => CONFLICT;
      expect((await evaluatePlanDecisions(1)).status).toBe('conflict');
      expect(sendAIMessage).toHaveBeenCalledTimes(2);
      expect(rows('plan_decision_checked')).toHaveLength(1);
      expect(JSON.parse(rows('plan_decision_checked')[0].metadata).result).toBe('conflict');
    },
  );

  test('metadata_write: 保存失敗時は保留し、復旧後に同じ判定を保存して承認する', async () => {
    const create = db.prisma.workflowTransition.create;
    db.prisma.workflowTransition.create = async () => {
      throw new Error('判定保存失敗');
    };
    try {
      expect(await evaluatePlanDecisions(1)).toEqual({ status: 'hold' });
      expect(rows('plan_decision_checked')).toHaveLength(0);
      expect(await evaluatePlanDecisions(1)).toEqual({ status: 'hold' });
      expect(sendAIMessage).toHaveBeenCalledTimes(1);
    } finally {
      db.prisma.workflowTransition.create = create;
    }
    expect(await evaluatePlanDecisions(1)).toEqual({ status: 'pass' });
    expect(rows('plan_decision_checked')).toHaveLength(1);
    expect(sendAIMessage).toHaveBeenCalledTimes(1);
  });

  test('metadata_retry: 保存障害中は再照合せず、復旧後は3回目で質問する', async () => {
    reply = async () => '判定できません';
    const create = db.prisma.workflowTransition.create;
    db.prisma.workflowTransition.create = async () => {
      throw new Error('判定保存失敗');
    };
    try {
      for (let i = 0; i < 3; i++) {
        expect(await evaluatePlanDecisions(1)).toEqual({ status: 'hold' });
      }
      expect(rows('plan_decision_checked')).toHaveLength(0);
      expect(sendAIMessage).toHaveBeenCalledTimes(1);
    } finally {
      db.prisma.workflowTransition.create = create;
    }
    expect((await evaluatePlanDecisions(1)).status).toBe('hold');
    expect((await evaluatePlanDecisions(1)).status).toBe('hold');
    const evaluation = await blocked();
    expect(evaluation.status).toBe('unjudged');
    expect(rows('plan_decision_checked')).toHaveLength(3);
    expect(sendAIMessage).toHaveBeenCalledTimes(3);
    expect(await raiseDecisionQuestion(1, evaluation, snapshot())).toBe(true);
    expect(db.state.task.workflowStatus).toBe('awaiting_question');
  });

  test('records result, hashes, decisions and counterexamples', async () => {
    reply = async () => CONFLICT;
    await blocked();
    const meta = JSON.parse(rows('plan_decision_checked')[0].metadata);
    expect(meta.result).toBe('conflict');
    expect(meta.planHash).toHaveLength(64);
    expect(meta.decisionsHash).toHaveLength(64);
    expect(meta.decisions[0]).toMatchObject({ id: 'D1', source: 'description' });
    expect(meta.conflicts[0]).toMatchObject({
      planQuote: PLAN_QUOTE,
      decisionQuote: DECISION_QUOTE,
    });
  });

  test('reuses a judgement for the same plan, and judges again after an edit', async () => {
    reply = async () => CONFLICT;
    await blocked();
    await blocked();
    expect(sendAIMessage).toHaveBeenCalledTimes(1);

    db.state.plan = `# 計画 v2\n${PLAN_QUOTE}\n`;
    await blocked();
    expect(sendAIMessage).toHaveBeenCalledTimes(2);
  });

  test('two concurrent evaluations make one model call', async () => {
    let release = (_value: string) => {};
    reply = () => new Promise((resolve) => (release = resolve));
    const both = Promise.all([evaluatePlanDecisions(1), evaluatePlanDecisions(1)]);
    await Bun.sleep(10);
    release('{"conflicts": []}');
    expect(await both).toEqual([{ status: 'pass' }, { status: 'pass' }]);
    expect(sendAIMessage).toHaveBeenCalledTimes(1);
  });

  test('a plan edited while the model was judging is held', async () => {
    reply = async () => {
      db.state.plan = '# 別の計画\n';
      return '{"conflicts": []}';
    };
    expect(await evaluatePlanDecisions(1)).toEqual({ status: 'hold' });
  });

  test('indeterminate holds twice, asks on the third, then stops calling', async () => {
    reply = async () => 'わかりません';
    expect((await evaluatePlanDecisions(1)).status).toBe('hold');
    expect((await evaluatePlanDecisions(1)).status).toBe('hold');
    expect((await evaluatePlanDecisions(1)).status).toBe('unjudged');
    expect((await evaluatePlanDecisions(1)).status).toBe('unjudged');
    expect(sendAIMessage).toHaveBeenCalledTimes(3);
  });

  test('an unreadable plan holds when decisions exist, passes when none do', async () => {
    db.state.plan = null;
    expect(await evaluatePlanDecisions(1)).toEqual({ status: 'hold' });
    db.state.task.description = '';
    expect(await evaluatePlanDecisions(1)).toEqual({ status: 'pass' });
    expect(sendAIMessage).not.toHaveBeenCalled();
  });
});

describe('raiseDecisionQuestion', () => {
  beforeEach(() => {
    reply = async () => CONFLICT;
  });

  test('parks the task, requeues a waiting item and survives a notify failure', async () => {
    db.state.queueItems = [{ status: 'waiting_approval' }];
    const evaluation = await blocked();

    expect(await raiseDecisionQuestion(1, evaluation, snapshot())).toBe(true);

    expect(db.state.task.workflowStatus).toBe('awaiting_question');
    expect(db.state.queueItems[0].status).toBe('queued');
    const pause = rows('plan_decision_conflict_question')[0];
    expect(pause.toStatus).toBe('awaiting_question');
    expect(JSON.parse(pause.metadata)).toMatchObject({
      previousStatus: 'plan_created',
      kind: 'execution_continuation',
    });
    // A second attempt on the parked task asks nothing again.
    expect(await raiseDecisionQuestion(1, evaluation, snapshot())).toBe(false);
    expect(rows('plan_decision_conflict_question')).toHaveLength(1);
  });

  test('does nothing after a stop, a newer task update or an override', async () => {
    const evaluation = await blocked();
    expect(await raiseDecisionQuestion(1, evaluation, snapshot(), () => true)).toBe(false);
    expect(await raiseDecisionQuestion(1, evaluation, { updatedAt: new Date(1) })).toBe(false);
    if (evaluation.status !== 'conflict') throw new Error('expected conflict');
    const { planHash, decisionsHash } = evaluation;
    db.add({
      cause: 'plan_decision_override',
      metadata: JSON.stringify({ planHash, decisionsHash }),
    });
    expect(await raiseDecisionQuestion(1, evaluation, snapshot())).toBe(false);
    expect(writeWorkflowFile).not.toHaveBeenCalled();
    expect(db.state.task.workflowStatus).toBe('plan_created');
    expect(rows('plan_decision_conflict_question')).toHaveLength(0);
  });
});

describe('interruptions while judging or raising', () => {
  test('a decision added while the model was judging is held', async () => {
    reply = async () => {
      db.state.task.description = `${db.state.task.description}\n\n## 決定事項\n- 追加の決定`;
      return '{"conflicts": []}';
    };
    expect(await evaluatePlanDecisions(1)).toEqual({ status: 'hold' });
  });

  test('two judgements left unanswered before a restart count toward the third', async () => {
    reply = async () => 'わかりません';
    await evaluatePlanDecisions(1);
    const first = rows('plan_decision_checked')[0];
    db.add({ cause: first.cause, metadata: first.metadata });
    expect((await evaluatePlanDecisions(1)).status).toBe('unjudged');
    expect(sendAIMessage).toHaveBeenCalledTimes(2);
  });

  test('a task updated between the check and the write gets no pause transition', async () => {
    reply = async () => CONFLICT;
    const evaluation = await blocked();
    const taken = snapshot();
    writeWorkflowFile.mockImplementationOnce(async (_t: number, _f: string, content: string) => {
      db.state.task.updatedAt = new Date(9999);
      return content;
    });

    expect(await raiseDecisionQuestion(1, evaluation, taken)).toBe(false);
    expect(db.state.task.workflowStatus).toBe('plan_created');
    expect(rows('plan_decision_conflict_question')).toHaveLength(0);
  });
});
