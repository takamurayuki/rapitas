/**
 * status-answer metrics tests
 *
 * "差し戻しは減っている？" and "CI はどうなった？" answered from a fixed
 * StatusSource.
 */
import { describe, expect, test } from 'bun:test';
import { answerStatus } from './status-answer';
import { ago, source, text } from './status-source.fixture';

describe('差し戻しと CI', () => {
  test('the bounce answer carries the definition', async () => {
    const a = await answerStatus(source(), { focus: 'bounces', taskId: null });
    expect(text(a)).toContain('段階1つあたりの差し戻し数');
    expect(text(a)).toContain('判断できる件数がありません');
  });

  test('the CI answer lists waits and recent results', async () => {
    const a = await answerStatus(
      source({
        transitions: [
          {
            taskId: 1580,
            cause: 'auto_merge_success',
            fromStatus: 'x',
            toStatus: 'y',
            metadata: null,
            createdAt: ago(60),
          },
          {
            taskId: 1581,
            cause: 'auto_merge_conflict_filed',
            fromStatus: 'x',
            toStatus: 'y',
            metadata: JSON.stringify({ reason: 'conflict in a.ts' }),
            createdAt: ago(50),
          },
        ],
      }),
      { focus: 'ci', taskId: null },
    );
    const body = text(a);
    expect(body).toContain('#1590');
    expect(body).toContain('通過・マージ済み');
    expect(body).toContain('conflict in a.ts');
  });
});

describe('差し戻しの変更有無の内訳', () => {
  const transitions = [
    {
      taskId: 1580,
      cause: 'verify_repair',
      fromStatus: 'verify_done',
      toStatus: 'in_progress',
      metadata: null,
      createdAt: ago(30),
    },
  ];
  const implementerRuns = [
    { id: 1, taskId: 1580, createdAt: ago(60), artifacts: null, executionTimeMs: 10 },
  ];

  test('the breakdown reaches the answer text', async () => {
    const a = await answerStatus(source({ transitions, implementerRuns }), {
      focus: 'bounces',
      taskId: null,
    });
    const body = text(a);
    expect(body).toContain('当日: 1件 / 0段階');
    expect(body).toContain(
      '当日の内訳: コードを変えた回の後 0件、変えずに終わった回の後 0件、不明 1件、実装の実行なし 0件／変更0件で終わった実装の実行 0件',
    );
    expect(body).toContain('基準（前の7日）の内訳:');
  });

  test('the totals survive a failed run read', async () => {
    const a = await answerStatus(source({ transitions, failImplementerRuns: true }), {
      focus: 'bounces',
      taskId: null,
    });
    const body = text(a);
    expect(body).toContain('当日: 1件 / 0段階');
    expect(body).toContain('内訳: 取得できませんでした');
  });
});
