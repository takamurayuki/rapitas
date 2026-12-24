/**
 * executing-tasks-response ユニットテスト
 *
 * toExecutingTaskResponse() が質問の選択肢（questionDetails）を
 * waiting_for_input の行だけに載せ、DB の JSON 文字列をオブジェクトに戻すことを
 * 純関数として検証する。Elysia / Prisma には依存しない。
 */
import { describe, test, expect } from 'bun:test';

import { toExecutingTaskResponse, type ExecutingResponseSource } from './executing-tasks-response';

const DETAILS = {
  headers: ['反映先'],
  options: [{ label: 'develop', description: '次の定期リリース' }, { label: 'release/1.4' }],
  multiSelect: false,
};

/** テスト用の実行行を生成する。 */
function makeRow(overrides: Partial<ExecutingResponseSource> = {}): ExecutingResponseSource {
  return {
    id: 1,
    status: 'waiting_for_input',
    startedAt: new Date('2026-12-01T00:00:00Z'),
    question: 'どちらに入れますか？',
    questionDetails: JSON.stringify(DETAILS),
    session: { id: 11, createdAt: new Date('2026-12-01T00:00:00Z'), config: { taskId: 7 } },
    ...overrides,
  };
}

const respond = (row: ExecutingResponseSource) =>
  toExecutingTaskResponse(row, new Map(), new Map());

describe('toExecutingTaskResponse() — questionDetails', () => {
  test('waiting_for_input の行は JSON 文字列をオブジェクトに戻して返す', () => {
    expect(respond(makeRow()).questionDetails).toEqual(DETAILS);
  });

  test('既にオブジェクトで来た値もそのまま返す', () => {
    expect(respond(makeRow({ questionDetails: DETAILS })).questionDetails).toEqual(DETAILS);
  });

  test('running の行は前の質問の選択肢が残っていても null', () => {
    const body = respond(makeRow({ status: 'running' }));
    expect(body.question).toBeNull();
    expect(body.questionDetails).toBeNull();
  });

  test('JSON として読めない文字列は null（例外を投げない）', () => {
    expect(respond(makeRow({ questionDetails: '{not json' })).questionDetails).toBeNull();
  });

  test('オブジェクト以外の JSON（配列・数値・文字列）は null', () => {
    for (const raw of ['[1,2]', '42', '"text"', 'null']) {
      expect(respond(makeRow({ questionDetails: raw })).questionDetails).toBeNull();
    }
  });

  test('questionDetails が無い・空の行は null で、キーは常にある', () => {
    for (const value of [null, undefined, '']) {
      const body = respond(makeRow({ questionDetails: value }));
      expect('questionDetails' in body).toBe(true);
      expect(body.questionDetails).toBeNull();
    }
  });
});
