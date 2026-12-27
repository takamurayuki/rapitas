/**
 * snapshot-limits status card tests (nav85)
 *
 * The mobile app saves its status answer card (POST /assistant/status, shown
 * as it came) as a `status` row. The kind must be accepted, or the save
 * queue drops the row as invalid and the card is gone from the space.
 */
import { describe, expect, test } from 'bun:test';
import { MESSAGE_KINDS } from './rapi-chat-types';
import { validateItem } from './snapshot-limits';

const card = JSON.stringify({
  v: 1,
  kind: 'status',
  status: {
    text: '自動実行の状況は？',
    answer: {
      focus: 'running',
      taskId: null,
      sections: [{ key: 'slots', lines: ['テーマ「rapitas」（実行中）: 処理済み 0件'] }],
      checkedAt: '2026-12-26T03:00:00.000Z',
    },
  },
});

describe('validateItem — status rows', () => {
  test('status is a message kind', () => {
    expect(MESSAGE_KINDS).toContain('status');
  });

  test('a status card row is accepted and its payload kept', () => {
    const r = validateItem({
      clientId: 'c1',
      role: 'assistant',
      kind: 'status',
      text: '',
      payload: card,
    } as never);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.item.payload).toBe(card);
  });

  test('the envelope must still name the row kind', () => {
    const wrong = JSON.stringify({ v: 1, kind: 'answer', answer: {} });
    expect(
      validateItem({
        clientId: 'c1',
        role: 'assistant',
        kind: 'status',
        text: '',
        payload: wrong,
      } as never),
    ).toEqual({ ok: false, code: 'invalid_payload' });
  });
});
