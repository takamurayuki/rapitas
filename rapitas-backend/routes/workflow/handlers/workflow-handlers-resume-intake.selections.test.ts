/**
 * Intake answer with selections, through the answer-question entry (task 1931).
 *
 * Pins the five rows of the boundary table: what lands in goals / constraints /
 * acceptanceCriteria / description when a first question is answered by a pick,
 * a pick plus text, text only, a partial pick, or an unknown key.
 */
import { describe, expect, test, beforeEach } from 'bun:test';
import {
  mockFindUnique,
  mockUpdate,
  mockUpdateMany,
  mockRecordTransition,
  mockArchiveWorkflowFile,
  mockReadWorkflowFile,
  resetAnswerMocks,
} from './workflow-handlers-resume.test-helpers';
import { buildIntakeQuestion } from '../../../services/intake/intake-question-template';
import { missingRequiredSpec } from '../../../services/task/task-spec-requirements';

const { handleAnswerWorkflowQuestion, applyIntakeQuestionAnswer } =
  await import('./workflow-handlers-resume');

const QUESTION = buildIntakeQuestion({
  title: 'T',
  missing: ['goals', 'constraints', 'acceptanceCriteria'],
  reasons: [],
  questions: [
    { field: 'goals', question: 'ゴールは？', options: ['速度を上げる', '保守性を上げる'] },
    { field: 'constraints', question: '制約は？', options: ['挙動を変えない', '最小変更'] },
    { field: 'acceptanceCriteria', question: '完了は？', options: ['テストが通る', '計測で確認'] },
  ],
});
const REASON = '## 理由\n速度が遅いと困るため。\n2行目の補足。';
const ALL_A = [
  { questionId: 'Q1', selectedKey: 'A' },
  { questionId: 'Q2', selectedKey: 'A' },
  { questionId: 'Q3', selectedKey: 'A' },
];

function row(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 1931,
    description: '本文',
    goals: null,
    constraints: null,
    acceptanceCriteria: null,
    userAcceptanceChecks: null,
    workflowStatus: 'awaiting_question',
    status: 'todo',
    workspaceId: null,
    haltReason: null,
    juryRunId: null,
    ...over,
  };
}

async function answer(
  body: Record<string, unknown>,
  taskRow: Record<string, unknown> = row(),
  question: string | null = QUESTION,
) {
  mockFindUnique.mockResolvedValue(taskRow);
  mockReadWorkflowFile.mockResolvedValue(question);
  const set: { status?: number } = {};
  const result = await handleAnswerWorkflowQuestion({
    params: { taskId: '1931' },
    body,
    set,
    headers: { 'x-rapitas-source': 'ui' },
  });
  return { result, set };
}

/** Lists the criteria write put on the row, as arrays. */
function written(): { goals?: string[]; constraints?: string[]; acceptanceCriteria?: string[] } {
  // The first updateMany is the answer-slot claim; the criteria write is the one carrying a list.
  const calls = mockUpdateMany.mock.calls as unknown as [{ data: Record<string, string> }][];
  const data = calls
    .map(([arg]) => arg.data)
    .find((d) => 'goals' in d || 'constraints' in d || 'acceptanceCriteria' in d);
  const parse = (v: string | undefined) => (v === undefined ? undefined : JSON.parse(v));
  return {
    goals: parse(data?.goals),
    constraints: parse(data?.constraints),
    acceptanceCriteria: parse(data?.acceptanceCriteria),
  };
}

function description(): string {
  return (mockUpdate.mock.calls[0][0] as { data: { description: string } }).data.description;
}

beforeEach(resetAnswerMocks);

describe('handleAnswerWorkflowQuestion — intake selections', () => {
  test('selection only writes labels to goals, constraints and acceptanceCriteria', async () => {
    await answer({ answer: 'ゴール: 速度を上げる', selections: ALL_A });
    expect(written()).toEqual({
      goals: ['速度を上げる'],
      constraints: ['挙動を変えない'],
      acceptanceCriteria: ['テストが通る'],
    });
    expect(description()).toContain('## 仕様補足（ユーザー選択）\nゴール: 速度を上げる');
  });

  test('selection plus free text keeps text out of goals', async () => {
    await answer({ answer: REASON, selections: ALL_A });
    const w = written();
    expect(w.goals).toEqual(['速度を上げる']);
    expect(w.constraints).toEqual(['挙動を変えない']);
    expect(w.acceptanceCriteria).toEqual(['テストが通る']);
    expect(description()).toContain(`## 仕様補足（ユーザー選択）\n${REASON}`);
    expect(JSON.stringify(w)).not.toContain('速度が遅いと困る');
  });

  // Entry chain: handleAnswerWorkflowQuestion -> applyQuestionAnswerByKind ->
  // applyIntakeQuestionAnswerLocked -> persistIntakeAnswer. Nothing below the handler is stubbed.
  test('entry reaches applyIntakeQuestionAnswerLocked and persistIntakeAnswer with the picks', async () => {
    await answer({ answer: REASON, selections: ALL_A });
    // applyIntakeQuestionAnswerLocked records the intake transition with the picks.
    expect(mockRecordTransition).toHaveBeenCalledWith(
      expect.objectContaining({
        cause: 'intake_question_answered',
        metadata: expect.objectContaining({ selections: ALL_A }),
      }),
    );
    // persistIntakeAnswer wrote the three fields and kept the text in the description only.
    expect(written().goals).toEqual(['速度を上げる']);
    expect(written().constraints).toEqual(['挙動を変えない']);
    expect(written().acceptanceCriteria).toEqual(['テストが通る']);
    expect(description()).toContain(REASON);
  });

  test('free text only keeps legacy behavior', async () => {
    await answer({ answer: REASON });
    expect(written()).toEqual({
      goals: [REASON],
      constraints: undefined,
      acceptanceCriteria: undefined,
    });
    expect(description()).toContain(`## 仕様補足（ユーザー選択）\n${REASON}`);
  });

  test('empty selections behaves as text only', async () => {
    await answer({ answer: REASON, selections: [] });
    expect(written().goals).toEqual([REASON]);
    expect(written().acceptanceCriteria).toBeUndefined();
  });

  test('partial selections fall back per field', async () => {
    await answer({ answer: REASON, selections: [{ questionId: 'Q3', selectedKey: 'B' }] });
    expect(written()).toEqual({
      goals: [REASON],
      constraints: undefined,
      acceptanceCriteria: ['計測で確認'],
    });
    expect(description()).toContain(`## 仕様補足（ユーザー選択）\n${REASON}`);
  });

  test('null selectedKey counts as no selection', async () => {
    await answer({
      answer: REASON,
      selections: [
        { questionId: 'Q1', selectedKey: null },
        { questionId: 'Q2', selectedKey: 'B' },
      ],
    });
    expect(written()).toEqual({
      goals: [REASON],
      constraints: ['最小変更'],
      acceptanceCriteria: undefined,
    });
  });

  test('existing value is not duplicated', async () => {
    await answer(
      { answer: REASON, selections: ALL_A },
      row({ goals: JSON.stringify(['速度を上げる']), constraints: JSON.stringify(['既存']) }),
    );
    expect(written().goals).toEqual(['速度を上げる']); // not added twice
    expect(written().constraints).toEqual(['既存', '挙動を変えない']);
  });

  /** Sends an answer that must be refused; returns the HTTP status and error the handler set. */
  async function refused(selections: unknown[]) {
    mockFindUnique.mockResolvedValue(row());
    mockReadWorkflowFile.mockResolvedValue(QUESTION);
    const set: { status?: number } = {};
    const err = await handleAnswerWorkflowQuestion({
      params: { taskId: '1931' },
      body: { answer: REASON, selections },
      set,
      headers: { 'x-rapitas-source': 'ui' },
    }).then(
      () => null,
      (e: Error) => e,
    );
    return { status: set.status, name: err?.name };
  }
  function expectNoWrites() {
    expect(mockUpdate).not.toHaveBeenCalled();
    expect(mockUpdateMany).not.toHaveBeenCalled(); // the slot claim is an updateMany too
    expect(mockArchiveWorkflowFile).not.toHaveBeenCalled();
    expect(mockRecordTransition).not.toHaveBeenCalled();
  }

  test('unknown key is rejected without writes', async () => {
    const out = await refused([{ questionId: 'Q1', selectedKey: 'Z' }]);
    expect(out).toEqual({ status: 400, name: 'ValidationError' });
    expectNoWrites();
  });

  test('unknown questionId is rejected without writes', async () => {
    const out = await refused([{ questionId: 'Q9', selectedKey: 'A' }]);
    expect(out).toEqual({ status: 400, name: 'ValidationError' });
    expectNoWrites();
  });

  test('a valid pick next to an unknown key still writes nothing', async () => {
    const out = await refused([
      { questionId: 'Q1', selectedKey: 'A' },
      { questionId: 'Q2', selectedKey: 'Z' },
    ]);
    expect(out.status).toBe(400);
    expectNoWrites();
  });

  test('question read failure refuses the answer without writes', async () => {
    mockFindUnique.mockResolvedValue(row());
    mockReadWorkflowFile.mockRejectedValue(new Error('read failed'));
    const attempt = handleAnswerWorkflowQuestion({
      params: { taskId: '1931' },
      body: { answer: REASON, selections: ALL_A },
      set: {},
      headers: { 'x-rapitas-source': 'ui' },
    });
    await expect(attempt).rejects.toThrow('read failed');
    expectNoWrites();
  });

  test('question re-issued after the check does not change which picks are written', async () => {
    mockFindUnique.mockResolvedValue(row());
    // First read (the check before the claim) sees the question; later reads see a re-issued one.
    mockReadWorkflowFile
      .mockResolvedValueOnce(QUESTION)
      .mockResolvedValue('# 新しい質問\njson:options なし');
    await handleAnswerWorkflowQuestion({
      params: { taskId: '1931' },
      body: { answer: REASON, selections: ALL_A },
      set: {},
      headers: { 'x-rapitas-source': 'ui' },
    });
    expect(written().goals).toEqual(['速度を上げる']);
    expect(written().acceptanceCriteria).toEqual(['テストが通る']);
  });

  test('legacy question without options ignores selections', async () => {
    await answer({ answer: REASON, selections: ALL_A }, row(), '# 質問\n選択肢Aか選択肢Bか');
    expect(written().goals).toEqual([REASON]);
    expect(written().acceptanceCriteria).toBeUndefined();
  });

  test('criteria write refusal still records the answer', async () => {
    mockUpdateMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValue({ count: 0 });
    await answer({ answer: REASON, selections: ALL_A });
    expect(description()).toContain(REASON);
    expect(mockArchiveWorkflowFile).toHaveBeenCalledWith(1931, 'question');
  });

  test('generated question body resolves selections through the answer entry', async () => {
    await answer({ answer: REASON, selections: [{ questionId: 'Q2', selectedKey: 'B' }] });
    expect(written().constraints).toEqual(['最小変更']);
  });

  test('system actor answer with selections writes the same fields', async () => {
    mockFindUnique.mockResolvedValue(row());
    mockReadWorkflowFile.mockResolvedValue(QUESTION);
    await applyIntakeQuestionAnswer({
      taskId: 1931,
      answer: REASON,
      actor: 'system',
      sourceLabel: '自動回答',
      selections: ALL_A,
    });
    expect(written().goals).toEqual(['速度を上げる']);
    expect(written().acceptanceCriteria).toEqual(['テストが通る']);
  });
});

describe('answered intake does not re-ask required spec', () => {
  test('answered intake does not re-ask required spec', async () => {
    await answer({ answer: REASON, selections: ALL_A });
    const w = written();
    const stored = {
      goals: w.goals,
      acceptanceCriteria: w.acceptanceCriteria,
      userAcceptanceChecks: null,
    };
    expect(missingRequiredSpec(stored)).toEqual([]);
  });

  test('a goals-only pick leaves the completion criterion missing', async () => {
    await answer({ answer: REASON, selections: [{ questionId: 'Q1', selectedKey: 'A' }] });
    const w = written();
    expect(
      missingRequiredSpec({ goals: w.goals, acceptanceCriteria: null, userAcceptanceChecks: null }),
    ).toEqual(['completionCriteria']);
  });
});
