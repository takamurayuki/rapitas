/**
 * question-timeout-notifications.test
 *
 * The two notices of the question-timeout pass (task 1654) carry the i18n key
 * and both the Japanese and English reason labels, so an English UI never
 * shows a Japanese reason.
 */
import { describe, test, expect, mock, beforeEach } from 'bun:test';

const createNotificationMock = mock((_p: Record<string, unknown>) => Promise.resolve({ id: 1 }));
mock.module('../../communication/notification-service', () => ({
  createNotification: createNotificationMock,
}));

const { notifyQuestionHeld, notifyQuestionWaitingHuman } =
  await import('../../communication/question-timeout-notifications');

const lastI18n = () =>
  (
    createNotificationMock.mock.calls.at(-1)![0] as {
      i18n: { key: string; params: Record<string, unknown> };
    }
  ).i18n;

beforeEach(() => createNotificationMock.mockClear());

describe('question-timeout notifications', () => {
  test('held: key, minutes and both reason labels', async () => {
    await notifyQuestionHeld(3, 'タスク', 'free_text', 15);
    expect(lastI18n()).toEqual({
      key: 'notification.types.question_held.title',
      params: {
        taskTitle: 'タスク',
        minutes: 15,
        reasonLabel: '自由に書く答えが要る問いがある',
        reasonLabelEn: 'a question needs a free-text answer',
      },
    });
    const call = createNotificationMock.mock.calls.at(-1)![0] as { link: string; message: string };
    expect(call.link).toBe('/?panel=3');
    expect(call.message).toContain('15分');
  });

  test('waiting: every reason code has a Japanese and an English label', async () => {
    for (const reason of [
      'theme_stopped',
      'protected_path',
      'marked',
      'no_reason',
      'override_hold',
      'already_excluded',
      'file_split_human_required',
      'file_split_apply_failed',
      'plan_decision_human_required',
      'plan_decision_apply_failed',
    ]) {
      await notifyQuestionWaitingHuman(1, 't', reason, 30);
      const { key, params } = lastI18n();
      expect(key).toBe('notification.types.question_timeout_waiting.title');
      expect(params.reasonLabel).not.toBe(reason);
      expect(String(params.reasonLabelEn)).toMatch(/^[\x20-\x7e]+$/);
    }
  });
});
