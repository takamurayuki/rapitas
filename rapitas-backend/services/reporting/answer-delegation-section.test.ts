/**
 * answer-delegation-section.test
 *
 * The daily report's shadow-answer section: what it shows per question kind and
 * per knowledge variant, that a failed read still ships the report, and that
 * runDailyReport includes it.
 */
import { beforeEach, describe, expect, test } from 'bun:test';
import {
  assistantActionFindMany,
  createNotificationMock,
  resetMocks,
  runDailyReport,
} from './daily-report-service.test-support';
const { formatAnswerDelegationSection, loadAnswerDelegationSummary } =
  await import('./answer-delegation-section');

/** A stored judged row of a design question. */
function stored(i: number, withK: string, withoutK: string) {
  const at = new Date(Date.UTC(2026, 10, 1, 0, i)).toISOString();
  const verdict = (v: string) => ({ verdict: v, reason: null });
  const variant = { outcome: 'answered', reason: null, selections: [], text: '' };
  return {
    id: i,
    argumentsJson: JSON.stringify({ key: `pause:${i}` }),
    resultJson: JSON.stringify({
      version: 1,
      key: `pause:${i}`,
      taskId: i,
      pauseTransitionId: i,
      state: 'judged',
      category: 'design_choice',
      needsHuman: false,
      variants: { withKnowledge: variant, withoutKnowledge: variant },
      verdicts: { withKnowledge: verdict(withK), withoutKnowledge: verdict(withoutK) },
      answeredAt: at,
    }),
  };
}
const section = async () => formatAnswerDelegationSection(await loadAnswerDelegationSummary());

beforeEach(resetMocks);

describe('the shadow answer section', () => {
  test('20 matches of 20: the kind may be delegated, others show their count', async () => {
    assistantActionFindMany.mockImplementation(() =>
      Promise.resolve(
        Array.from({ length: 20 }, (_, i) => stored(i + 1, 'match', 'indeterminate')),
      ),
    );
    const text = await section();
    expect(text).toContain('## 影の回答と委任の判定');
    expect(text).toContain('| 設計の選択 | 100.0%（20/20） | 委任可 |');
    expect(text).toContain('| 完了条件の採否 | —（0件） | 不可（20件未満） |');
    expect(text).toContain('| あり | 100.0%（20/20） |');
    expect(text).toContain('| なし | —（0件） |');
    expect(text).toContain('判定済み 20件');
    expect(text).toContain('保護パス');
  });

  test('19 judged: not yet delegable', async () => {
    assistantActionFindMany.mockImplementation(() =>
      Promise.resolve(Array.from({ length: 19 }, (_, i) => stored(i + 1, 'match', 'match'))),
    );
    expect(await section()).toContain('| 設計の選択 | 100.0%（19/19） | 不可（20件未満） |');
  });

  test('an unparsable row is reported and blocks delegation', async () => {
    assistantActionFindMany.mockImplementation(() =>
      Promise.resolve([
        ...Array.from({ length: 20 }, (_, i) => stored(i + 1, 'match', 'match')),
        { id: 99, argumentsJson: '{}', resultJson: '{broken' },
      ]),
    );
    const text = await section();
    expect(text).toContain('不可（読めない記録がある）');
    expect(text).toContain('読めない記録 1件');
  });

  test('a failed read becomes a sentence, not an exception', async () => {
    assistantActionFindMany.mockImplementation(() => Promise.reject(new Error('db down')));
    expect(await section()).toBe(
      '## 影の回答と委任の判定\n\n影の回答の記録を集計できませんでした。',
    );
  });

  test('the daily report carries the section and its numbers', async () => {
    assistantActionFindMany.mockImplementation(() =>
      Promise.resolve([stored(1, 'match', 'mismatch')]),
    );
    expect(await runDailyReport()).toBe(1);
    const metadata = createNotificationMock.mock.calls[0][0].metadata as {
      reportMarkdown: string;
      sections: { answerDelegation: unknown };
    };
    expect(metadata.reportMarkdown).toContain('## 影の回答と委任の判定');
    expect(metadata.reportMarkdown).toContain('| 設計の選択 | 100.0%（1/1） | 不可（20件未満） |');
    expect(metadata.reportMarkdown).toContain('| なし | 0.0%（0/1） |');
    expect(metadata.sections.answerDelegation).toBeTruthy();
  });
});
