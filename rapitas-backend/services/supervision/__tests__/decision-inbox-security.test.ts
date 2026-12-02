import { describe, expect, test } from 'bun:test';
import { collectSecuritySpecs } from '../decision-inbox-security';
import { fakeInboxStore, questionBody } from './decision-inbox-fakes';

describe('collectSecuritySpecs', () => {
  test('includes tasks whose title starts with [Security]', async () => {
    const store = fakeInboxStore({
      findSecurityTitledTasks: async () => [
        { id: 1, title: '[Security] 禁止コマンド' },
        { id: 2, title: 'About [Security] midway' },
        { id: 3, title: 'plain' },
      ],
    });
    const { titled, questions } = await collectSecuritySpecs(store);
    expect(titled.map((i) => i.taskId)).toEqual([1]);
    expect(titled[0]!.kind).toBe('securitySpec');
    expect(questions).toEqual([]);
  });

  test('includes an intake question about auth or public exposure', async () => {
    const store = fakeInboxStore({
      findAwaitingQuestions: async () => [
        {
          taskId: 5,
          title: 'api',
          content: questionBody(
            [{ options: [{ key: 'A' }], recommended: 'A' }],
            '## 質問 1\n認証なしで外部公開しますか',
          ),
        },
        {
          taskId: 6,
          title: 'ui',
          content: questionBody([{ options: [{ key: 'A' }] }], '## 質問 1\n色を決めてください'),
        },
        {
          taskId: 7,
          title: 'not intake',
          content: questionBody([{ options: [{ key: 'A' }] }], '# 質問\n認証について'),
        },
      ],
    });
    const { questions } = await collectSecuritySpecs(store);
    expect(questions.map((i) => i.taskId)).toEqual([5]);
    expect(questions[0]!.recommended).toBe('A');
  });

  test('the real intake layout — guidance before the 質問 heading — is recognised', async () => {
    const store = fakeInboxStore({
      findAwaitingQuestions: async () => [
        {
          taskId: 8,
          title: 'intake',
          content: questionBody(
            [{ options: [{ key: 'A' }] }],
            [
              '# 仕様の確認',
              '',
              '以下に答えてください。',
              '',
              '## 質問1: 公開範囲',
              'OAuth トークンを使いますか',
            ].join('\n'),
          ),
        },
      ],
    });
    expect((await collectSecuritySpecs(store)).questions.map((i) => i.taskId)).toEqual([8]);
  });

  test('an explicit spec_change kind marks an intake question without the heading', async () => {
    const body = questionBody(
      [{ options: [{ key: 'A' }] }],
      ['# 確認', '認証方式'].join('\n'),
    ).replace('{"questions"', '{"kind":"spec_change","questions"');
    const store = fakeInboxStore({
      findAwaitingQuestions: async () => [{ taskId: 9, title: 'k', content: body }],
    });
    expect((await collectSecuritySpecs(store)).questions.map((i) => i.taskId)).toEqual([9]);
  });

  test('empty input yields an empty list', async () => {
    expect(await collectSecuritySpecs(fakeInboxStore())).toEqual({ titled: [], questions: [] });
  });
});
