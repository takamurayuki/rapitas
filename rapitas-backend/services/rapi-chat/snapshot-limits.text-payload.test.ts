/**
 * snapshot-limits text payload tests (nav78 design §2.5)
 *
 * A text reply row may carry the notes passed for it as
 * `{"v":1,"kind":"text","text":{"references":[...]}}`; anything else on a
 * text row is still refused, and a plain text row still has no payload.
 */
import { describe, expect, test } from 'bun:test';
import { validateItem } from './snapshot-limits';

const item = (payload: unknown) => ({
  clientId: 'c1',
  role: 'assistant',
  kind: 'text',
  text: '面数は10面です。',
  payload,
});
const refs = JSON.stringify({
  v: 1,
  kind: 'text',
  text: { references: [{ noteId: 'n1', title: 'メモ', updatedAt: '2026-12-06T00:00:00.000Z' }] },
});

describe('validateItem — text rows', () => {
  test('a references payload is accepted and kept', () => {
    const r = validateItem(item(refs) as never);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.item.payload).toBe(refs);
  });

  test('a plain text row still has no payload', () => {
    const r = validateItem(item(undefined) as never);
    expect(r.ok && r.item.payload).toBeNull();
  });

  test.each([
    ['another kind', JSON.stringify({ v: 1, kind: 'answer' })],
    ['no version', JSON.stringify({ kind: 'text' })],
    ['broken JSON', '{"v":1,'],
  ])('%s is refused', (_label, payload) => {
    expect(validateItem(item(payload) as never)).toEqual({ ok: false, code: 'invalid_payload' });
  });

  test('a non-string payload is refused', () => {
    expect(validateItem(item({ v: 1 }) as never)).toEqual({ ok: false, code: 'invalid_payload' });
  });
});
