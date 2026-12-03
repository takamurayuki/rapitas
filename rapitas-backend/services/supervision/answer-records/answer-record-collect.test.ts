/**
 * answer-record-collect.test
 *
 * Answer records on a real SQLite database: the four answer paths, what is
 * recorded as unknown, and the outcome after an answer.
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import {
  AB,
  answered,
  closeDb,
  current,
  db,
  NOW,
  pause,
  PROXY,
  qmd,
  resetDb,
  task,
  tr,
  version,
} from './answer-record.fixture';

const noop = () => {};
const logger = { info: noop, warn: noop, error: noop, debug: noop, fatal: noop };
mock.module('../../../config/logger', () => ({
  createLogger: () => logger,
  logger,
  getBackendLogFilePath: () => '/tmp/backend.log',
}));
mock.module('../../../config/database', () => ({ prisma: db }));

const { collectAnswerRecords } = await import('./answer-record-collect');
const { computeOutcome } = await import('./answer-record-outcome');
const { FILE_SPLIT_QUESTION_ID } = await import('./question-category');
type Db = Parameters<typeof collectAnswerRecords>[0];
const collect = () => collectAnswerRecords(db as unknown as Db, NOW);
const only = async (taskId: number) => (await collect()).filter((r) => r.taskId === taskId);

beforeEach(resetDb);
afterAll(closeDb);

describe('the four answer paths', () => {
  test('question_resolved by proxy with selections, then bounced twice and asked again', async () => {
    const id = await task('completed');
    const p = await pause(id, 10, 'file_saved:question', { kind: 'execution_continuation' });
    const a = await tr(id, 20, 'question_resolved', {
      meta: { sourceLabel: PROXY, selections: [{ questionId: 'Q1', selectedKey: 'B' }] },
    });
    await version(id, 20, AB);
    await tr(id, 30, 'verify_repair', { actor: 'system' });
    await tr(id, 40, 'verify_repair', { actor: 'system' });
    await pause(id, 50);
    // The completion is read from this transition, not from Task.workflowStatus.
    await tr(id, 60, 'file_saved:verify', { actor: 'system', to: 'completed' });
    await current(id, answered(AB, 'B\n理由: 安全だから'));
    const [r] = await only(id);
    expect(r).toMatchObject({
      key: `pause:${p}`,
      answerTransitionIds: [a],
      answeredBy: 'proxy',
      category: 'design_choice',
      questionKind: 'execution_continuation',
      answerText: 'B\n理由: 安全だから',
      reason: '安全だから',
      outcome: { reQuestioned: true, bounceCount: 2, completed: true },
      unknownFields: [],
    });
    expect(r.questions![0]).toMatchObject({
      recommended: 'A',
      selectedKey: 'B',
      selectionSource: 'selections',
    });
    expect(r.questions![0].options[1]).toMatchObject({ key: 'B', mutatesGate: true });
  });

  test('question_resolved by a person without selections: restored from the body', async () => {
    const id = await task();
    await pause(id, 10);
    await tr(id, 20, 'question_resolved', { meta: { sourceLabel: 'ユーザー選択' } });
    await version(id, 20, AB);
    await current(id, answered(AB, 'A: 推奨どおり'));
    const [r] = await only(id);
    expect(r.answeredBy).toBe('human');
    expect(r.questions![0]).toMatchObject({ selectedKey: 'A', selectionSource: 'key' });
    expect(r.outcome).toMatchObject({ reQuestioned: false, bounceCount: 0, completed: false });
  });

  test('past question_resolved without a label: answeredBy unknown, not guessed as a person', async () => {
    const id = await task();
    await pause(id, 10);
    await tr(id, 20, 'question_resolved');
    await version(id, 20, AB);
    await current(id, answered(AB, 'A'));
    const [r] = await only(id);
    expect(r.answeredBy).toBe('unknown');
  });

  test('past intake_question_answered without a label: answeredBy unknown, free-text purpose', async () => {
    const id = await task();
    await pause(id, 10, 'intake_question');
    await tr(id, 20, 'intake_question_answered');
    await version(id, 20, '# 目的を教えてください');
    await current(id, answered('# 目的を教えてください', '目的は速さ'));
    const [r] = await only(id);
    expect(r).toMatchObject({
      answeredBy: 'unknown',
      category: 'purpose_free_text',
      questionKind: 'spec_change',
      questions: null,
      answerText: '目的は速さ',
      unknownFields: ['questions'],
      unknownReasons: { questions: 'no_options_block' },
    });
  });

  test('plan_revision_requested routed by a proxy answer: answer and choice from the instruction', async () => {
    const id = await task();
    const q = qmd([
      {
        id: 'Q1',
        summary: '方針',
        options: [
          { key: 'A', label: '計画を作り直す', planRevision: true },
          { key: 'B', label: 'そのまま' },
        ],
        recommended: 'B',
      },
    ]);
    await pause(id, 10);
    const instruction =
      '質問「方針」への回答により計画改訂が要求されました。選択: 計画を作り直す（範囲）。回答本文: 理由: 範囲が違う';
    await tr(id, 20, 'plan_revision_requested', {
      to: 'research_done',
      meta: { instruction, source: 'オペレーター', routing: 'revision' },
    });
    await current(id, q);
    const [r] = await only(id);
    expect(r).toMatchObject({
      answerCause: 'plan_revision_requested',
      answeredBy: 'proxy',
      revisionRequested: true,
      answerText: '理由: 範囲が違う',
      reason: '範囲が違う',
    });
    expect(r.questions![0]).toMatchObject({ selectedKey: 'A', selectionSource: 'instruction' });
  });

  test('a revision not routed from an answer, or adopted automatically, is not recorded', async () => {
    const id = await task();
    await pause(id, 10);
    await tr(id, 20, 'plan_revision_requested', {
      meta: { instruction: 'x', source: 'ユーザー', routing: 'resume' },
    });
    await pause(id, 30);
    await tr(id, 40, 'plan_revision_requested', {
      meta: { instruction: 'x', source: 'システム（自動採用）', routing: 'revision' },
    });
    await tr(id, 50, 'plan_revision_requested', {
      meta: { instruction: '手動の改訂', source: 'ユーザー' },
    });
    expect(await only(id)).toEqual([]);
  });

  test('task_fit_split_declined and question_resolved of one pause: one record', async () => {
    const id = await task();
    const q = qmd([
      {
        id: 'criteria',
        options: [
          { key: 'adopt', label: '採用' },
          { key: 'keep', label: '維持' },
        ],
        recommended: 'adopt',
      },
      {
        id: 'split',
        options: [
          { key: 'split', label: '分ける' },
          { key: 'keep', label: '分けない' },
        ],
        recommended: 'split',
      },
    ]);
    await pause(id, 10, 'criteria_review_question');
    const s = await tr(id, 20, 'task_fit_split_declined', { actor: 'system', to: 'research_done' });
    const a = await tr(id, 21, 'question_resolved', {
      meta: {
        sourceLabel: PROXY,
        selections: [
          { questionId: 'criteria', selectedKey: 'keep' },
          { questionId: 'split', selectedKey: 'keep' },
        ],
      },
    });
    await version(id, 21, q);
    await current(id, answered(q, 'criteria: keep\nsplit: keep'));
    const records = await only(id);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      answerCause: 'question_resolved',
      answerTransitionIds: [s, a],
      splitDeclined: true,
      category: 'mixed',
    });
    expect(records[0].questions!.map((x) => x.category)).toEqual(['criteria_adoption', 'other']);
  });

  test('an automatic adoption (actor system) is not recorded; an answer without a pause is keyed by itself', async () => {
    const id = await task();
    const a = await tr(id, 5, 'question_resolved', { meta: { sourceLabel: PROXY } });
    await pause(id, 10);
    await tr(id, 20, 'question_resolved', {
      actor: 'system',
      meta: { sourceLabel: '推奨案の自動採用（無応答タイムアウト）' },
    });
    const records = await only(id);
    expect(records.map((r) => r.key)).toEqual([`answer:${a}`]);
    expect(records[0].pauseTransitionId).toBeNull();
    expect(records[0].unknownReasons.questions).toBe('no_prior_version');
  });

  test('ambiguous versions: the question and answer are recorded as unknown', async () => {
    const id = await task();
    await pause(id, 10);
    await tr(id, 20, 'question_resolved', { meta: { sourceLabel: PROXY } });
    await version(id, 20, AB);
    await version(id, 20, `${AB}\n`);
    const [r] = await only(id);
    expect(r.questions).toBeNull();
    expect(r.unknownFields).toEqual(expect.arrayContaining(['questions', 'answerText', 'reason']));
    expect(r.unknownReasons.questions).toBe('answer_version_ambiguous');
  });

  test('two answered pauses in a row: bounces are counted in each window only', async () => {
    const id = await task();
    await pause(id, 10);
    await tr(id, 20, 'question_resolved', { meta: { sourceLabel: PROXY } });
    await tr(id, 30, 'verify_repair', { actor: 'system' });
    await pause(id, 40);
    await tr(id, 50, 'question_resolved', { meta: { sourceLabel: PROXY } });
    const [first, second] = await only(id);
    expect(first.outcome).toMatchObject({ reQuestioned: true, bounceCount: 1 });
    expect(second.outcome).toMatchObject({ reQuestioned: false, bounceCount: 0 });
  });
});

describe('edges', () => {
  test('no answers at all: no records', async () => {
    await pause(await task(), 10);
    expect(await collect()).toEqual([]);
  });

  test('task row missing: outcome is unknown, never guessed', () => {
    const r = computeOutcome({
      lastAnswerId: 1,
      windowEndId: 9,
      transitions: [],
      taskStatus: undefined,
      now: NOW,
    });
    expect(r).toMatchObject({
      outcome: { reQuestioned: null, bounceCount: null, completed: null },
      unknown: 'task_missing',
    });
  });

  test('the local file-split id matches the one the question writer uses', async () => {
    const mod = await import('../../workflow/task-fit/file-split/file-split-question');
    expect(FILE_SPLIT_QUESTION_ID).toBe(mod.FILE_SPLIT_QUESTION_ID);
  });
});
