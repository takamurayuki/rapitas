/**
 * plan-decision-judge-input.test
 *
 * Task 1870: the judge receives each decision's reason and date, and a reply
 * that only carries notes is recorded without stopping auto-approval. Whether
 * the model chooses a note is not testable here; that is read from production
 * records.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { aiClientStub } from '../../../tests/helpers/ai-client-stub';
import { createFakeDb } from './plan-decision-test-db';
import { buildDescriptionRecord } from './description-record';
import { listDescriptionSections } from './description-sections';
import { orderDecisions, type TimelineRow } from './decision-timeline';
import {
  fixtureDescription,
  fixtureNoteReply,
  NOTE_FIXTURES,
} from './plan-decision-judge-fixtures';

const db = createFakeDb();
const noop = () => {};
const logger = { info: noop, warn: noop, error: noop, debug: noop };
mock.module('../../../config/logger', () => ({ createLogger: () => logger, logger }));
mock.module('../../../config/database', () => ({ prisma: db.prisma }));

let reply = '{"conflicts": []}';
const sent: { systemPrompt: string; content: string }[] = [];
mock.module('../../../utils/ai-client', () =>
  aiClientStub({
    sendAIMessage: async (args: { systemPrompt: string; messages: { content: string }[] }) => {
      sent.push({ systemPrompt: args.systemPrompt, content: args.messages[0].content });
      return { content: reply, tokensUsed: 1 };
    },
  }),
);
mock.module('../../communication/notification-service', () => ({
  notifyIntakeQuestionPending: async () => null,
}));
mock.module('../plan-approval-queue-sync', () => ({
  syncAfterPlanApprovalAndNotifyTheme: async () => ({ released: 0 }),
}));
mock.module('../plan-growth/plan-growth-gate', () => ({
  PLAN_GROWTH_HOLD_CAUSE: 'plan_growth_hold',
  MAX_CARVE_OUTS: 2,
  evaluatePlanGrowth: async () => ({ verdict: 'pass', content: null }),
}));
mock.module('../../memory/decision-journal', () => ({ recordPlanDecision: async () => {} }));

const { evaluatePlanDecisions } = await import('./plan-decision-gate');
const { maybeAutoApprovePlan } = await import('../plan-auto-approve');
const { parseJudgeReply } = await import('./plan-decision-judge');

const checked = () =>
  JSON.parse(db.state.transitions.find((t) => t.cause === 'plan_decision_checked')!.metadata);
const answer = (text: string, createdAt: Date): TimelineRow => ({
  id: 1,
  createdAt,
  cause: 'question_resolved',
  metadata: JSON.stringify({ operatorAnswer: { answer: text } }),
});
const reasonOf = (text: string) => orderDecisions([], [answer(text, new Date(0))])[0].reason;

beforeEach(() => {
  db.reset();
  db.state.plan = '# 計画\n';
  reply = '{"conflicts": []}';
  sent.length = 0;
});

describe('reasons and dates of a decision', () => {
  test('half and full width colons', () => {
    expect(reasonOf('d1: A。理由: 半角')).toBe('d1: A。理由: 半角');
    expect(reasonOf('d1: A。理由：全角')).toBe('d1: A。理由：全角');
  });

  test('a decision without a reason says none', async () => {
    expect(reasonOf('d1: A にする。理由は特になし')).toBeUndefined();
    db.state.task.description = '## 決定事項\n- 方式A';
    await evaluatePlanDecisions(1);
    expect(sent[0].content).toContain('理由: なし');
  });

  test('CRLF paragraphs', () => {
    const text = 'd1: A。理由: 一つ目\r\n\r\nd2: B\r\n\r\nd3: C。理由：三つ目';
    expect(reasonOf(text)).toBe('d1: A。理由: 一つ目\nd3: C。理由：三つ目');
  });

  test('dates do not change the order', () => {
    const description = '## 決定事項\n- 作成時の決定';
    const rows = [answer('あとの回答', new Date(100))];
    // A creation time later than the answer (a split child) must not reorder.
    const dated = orderDecisions(listDescriptionSections(description), rows, new Date(5000));
    expect(dated.map((d) => d.text)).toEqual(['- 作成時の決定', 'あとの回答']);
    expect(dated[0]).toMatchObject({ decidedAt: new Date(5000), estimated: true });
    expect(dated[1].decidedAt).toEqual(new Date(100));
    expect(dated[1].estimated).toBeUndefined();
  });

  test('a section with an update record takes that date, not an estimate', () => {
    const description = '## 決定事項\n- 追記した決定';
    const record = buildDescriptionRecord({
      before: '',
      after: description,
      source: 'task_update',
      workspaceId: null,
    })!;
    const [decision] = orderDecisions(
      listDescriptionSections(description),
      [{ id: 1, createdAt: new Date(700), cause: record.cause, metadata: record.metadata }],
      new Date(1),
    );
    expect(decision.decidedAt).toEqual(new Date(700));
    expect(decision.estimated).toBeUndefined();
  });

  test('the gate sends dates and reasons to the model', async () => {
    db.state.task.description = '## 決定事項\n- 方式A';
    db.add({
      cause: 'question_resolved',
      createdAt: new Date('2026-12-08T11:09:41Z'),
      metadata: JSON.stringify({ operatorAnswer: { answer: 'B にする。理由: 速いため' } }),
    });

    await evaluatePlanDecisions(1);

    const { content, systemPrompt } = sent[0];
    expect(content).toContain(
      `### D1\n決定日時: ${new Date(500).toISOString()}（推定: タスクの作成日時）\n理由: なし`,
    );
    expect(content).toContain(
      '### D2\n決定日時: 2026-12-08T11:09:41.000Z\n理由: B にする。理由: 速いため',
    );
    for (const kind of ['narrowed', 'kept_existing', 'unsure']) {
      expect(systemPrompt).toContain(kind);
    }
    expect(checked().decisions[1]).toMatchObject({
      decidedAt: '2026-12-08T11:09:41.000Z',
      reason: 'B にする。理由: 速いため',
    });
  });
});

describe('notes', () => {
  test.each(NOTE_FIXTURES)(
    '1799 and 1857 notes are recorded and auto-approved: $taskId',
    async (fixture) => {
      db.state.task.description = fixtureDescription(fixture);
      db.state.plan = `# 計画\n\n${fixture.planQuote}\n`;
      reply = fixtureNoteReply(fixture);

      const result = await maybeAutoApprovePlan(1, 'ja', { autoAdvance: false });

      expect(result.autoApproved).toBe(true);
      expect(db.state.task.workflowStatus).toBe('plan_approved');
      expect(db.state.questions).toHaveLength(0);
      expect(sent[0].content).toContain(fixture.reason ? `理由: ${fixture.reason}` : '理由: なし');
      expect(checked()).toMatchObject({
        result: 'consistent',
        conflicts: [],
        notes: [{ kind: fixture.noteKind, planQuote: fixture.planQuote }],
      });
    },
  );

  const DECISIONS = [{ id: 'D1', source: 'description' as const, text: '掃除は runner が行う' }];
  const PLAN = 'runner が掃除する案は採らない。掃除は夜だけにする。';
  const item = (kind: string, over: Record<string, unknown> = {}) => ({
    decisionId: 'D1',
    decisionQuote: '掃除は runner が行う',
    planQuote: '掃除は夜だけにする',
    kind,
    reason: 'r',
    ...over,
  });
  const parse = (body: unknown) => parseJudgeReply(JSON.stringify(body), PLAN, DECISIONS);

  test('missing or malformed notes are ignored', () => {
    for (const notes of [undefined, [], 'none', {}, [null], [item('rejected')]]) {
      expect(parse({ conflicts: [], notes })).toEqual({ result: 'consistent' });
    }
    // A broken entry beside a sound one drops only the broken one.
    expect(parse({ conflicts: [], notes: [null, item('rejected'), item('unsure')] })).toMatchObject(
      { result: 'consistent', notes: [{ kind: 'unsure' }] },
    );
  });

  test('a note with an unreal quote is dropped', () => {
    const unreal = item('unsure', { planQuote: '掃除' });
    expect(parse({ conflicts: [], notes: [unreal] })).toEqual({ result: 'consistent' });
    const verdict = parse({ conflicts: [], notes: [unreal, item('narrowed')] });
    expect(verdict.notes?.map((n) => n.kind)).toEqual(['narrowed']);
  });

  test('a conflict beside a note still blocks', () => {
    const verdict = parse({
      conflicts: [item('rejected', { planQuote: 'runner が掃除する案は採らない' })],
      notes: [item('narrowed')],
    });
    expect(verdict).toMatchObject({ result: 'conflict', notes: [{ kind: 'narrowed' }] });
    expect(verdict.result === 'conflict' && verdict.conflicts).toHaveLength(1);
  });

  test('a note kind inside conflicts does not hold', () => {
    expect(parse({ conflicts: [item('unsure')] })).toMatchObject({
      result: 'consistent',
      notes: [{ kind: 'unsure' }],
    });
  });

  test('a note does not rescue an unproven conflict', () => {
    const verdict = parse({ conflicts: [item('rejected', { planQuote: '存在しない引用の文章' })] });
    expect(verdict.result).toBe('indeterminate');
    const both = parse({ conflicts: [item('other'), item('narrowed')] });
    expect(both.result).toBe('indeterminate');
  });
});
