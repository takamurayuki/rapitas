/**
 * operator-decisions.test
 *
 * Which writings count as an operator decision, and which are excluded.
 */
import { describe, test, expect, mock, beforeEach } from 'bun:test';
import { createFakeDb } from './plan-decision-test-db';
import { buildDescriptionRecord } from './description-record';

const db = createFakeDb();
const noop = () => {};
const logger = { info: noop, warn: noop, error: noop, debug: noop };
mock.module('../../../config/logger', () => ({ createLogger: () => logger, logger }));
mock.module('../../../config/database', () => ({ prisma: db.prisma }));

const {
  collectOperatorDecisions,
  extractDecisionSections,
  extractIntakeAnswers,
  hashDecisions,
  buildOperatorDecisionSection,
} = await import('./operator-decisions');

beforeEach(() => {
  db.reset();
  db.state.task.description = '';
});

describe('extractDecisionSections', () => {
  test('heading, label line, bracketed label and English heading', () => {
    expect(extractDecisionSections('## 決定事項\n- A\n\n## 注意\n- B')).toEqual(['- A']);
    expect(extractDecisionSections('決定事項:\n- A\nやること:\n- B')).toEqual(['- A']);
    expect(extractDecisionSections('決定事項（運用者）： 方式Aにする')).toEqual(['方式Aにする']);
    expect(extractDecisionSections('### Decisions\nuse A\n### Notes\nx')).toEqual(['use A']);
  });

  test('empty description, empty section and unrelated text give nothing', () => {
    expect(extractDecisionSections('')).toEqual([]);
    expect(extractDecisionSections('## 決定事項\n\n## 注意\n- B')).toEqual([]);
    expect(extractDecisionSections('決定事項を守ること。')).toEqual([]);
  });
});

describe('extractIntakeAnswers', () => {
  test('keeps human answers and drops auto-adopted ones', () => {
    const text = [
      '本文',
      '## 仕様補足（ユーザー選択）',
      '## Q1: 方式',
      '方式Aにする',
      '## 仕様補足（推奨案の自動採用（無応答タイムアウト））',
      '方式Bにする',
    ].join('\n');
    expect(extractIntakeAnswers(text)).toEqual(['## Q1: 方式\n方式Aにする']);
  });
});

describe('collectOperatorDecisions', () => {
  test('no decision anywhere → empty', async () => {
    expect(await collectOperatorDecisions(1)).toEqual([]);
    expect(await buildOperatorDecisionSection(1, 'ja')).toBe('');
  });

  test('numbers description, intake, answer and revision decisions oldest first', async () => {
    db.state.task.description =
      '## 決定事項\n- 方式A\n\n## 仕様補足（answer-question）\n画面も直す';
    db.add({
      cause: 'question_resolved',
      metadata: JSON.stringify({
        operatorAnswer: { answer: '保存先は DB にする', questionExcerpt: 'どこに保存するか' },
      }),
    });
    db.add({ cause: 'question_resolved', metadata: '{"source":"transition_metadata"}' });
    db.add({
      cause: 'plan_revision_requested',
      metadata: JSON.stringify({ instruction: '通知は出さない', source: 'ユーザー' }),
    });
    db.add({
      cause: 'plan_revision_requested',
      metadata: JSON.stringify({ instruction: '自動の案', source: 'システム（自動採用）' }),
    });
    db.add({ cause: 'plan_revision_requested', metadata: 'not json' });

    const decisions = await collectOperatorDecisions(1);

    expect(decisions.map((d) => [d.id, d.source, d.text])).toEqual([
      ['D1', 'description', '- 方式A'],
      ['D2', 'intake_answer', '画面も直す'],
      ['D3', 'question_answer', '保存先は DB にする'],
      ['D4', 'revision', '通知は出さない'],
    ]);
    expect(decisions[2].context).toBe('どこに保存するか');
    expect(hashDecisions(decisions)).not.toBe(hashDecisions(decisions.slice(1)));
  });

  test('a description decision written after an older revision outranks it', async () => {
    db.state.task.description = '## 決定事項\n- runner が CAS で claim する';
    db.add({
      cause: 'plan_revision_requested',
      metadata: JSON.stringify({ instruction: 'runner は読むだけにする', source: 'ユーザー' }),
    });
    const record = buildDescriptionRecord({
      before: '',
      after: db.state.task.description as string,
      source: 'task_update',
      workspaceId: null,
    })!;
    db.add({ cause: record.cause, metadata: record.metadata });

    const decisions = await collectOperatorDecisions(1);

    expect(decisions.map((d) => [d.id, d.source])).toEqual([
      ['D1', 'revision'],
      ['D2', 'description'],
    ]);
  });

  test('the planner section lists every decision as a constraint', async () => {
    db.state.task.description = '## 決定事項\n- 方式A';
    const section = await buildOperatorDecisionSection(1, 'ja');
    expect(section).toContain('却下できない制約');
    expect(section).toContain('## D1 (description)\n- 方式A');
    expect(await buildOperatorDecisionSection(1, 'en')).toContain('Non-negotiable');
  });
});
