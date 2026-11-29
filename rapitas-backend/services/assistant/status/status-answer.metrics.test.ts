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
