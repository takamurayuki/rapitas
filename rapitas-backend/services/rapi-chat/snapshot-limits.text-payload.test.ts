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

  const env = (text: unknown, extra: Record<string, unknown> = {}) =>
    JSON.stringify({ v: 1, kind: 'text', text, ...extra });
  const ref = (over: Record<string, unknown> = {}) => ({
    noteId: 'n1',
    title: 'メモ',
    updatedAt: '2026-12-06T00:00:00.000Z',
    ...over,
  });

  test.each([
    ['updatedAt omitted', env({ references: [{ noteId: 'n1', title: 'メモ' }] })],
    ['no references at all (empty list)', env({ references: [] })],
    [
      'ten references',
      env({ references: Array.from({ length: 10 }, (_, i) => ref({ noteId: `n${i}` })) }),
    ],
    // 100 code points of a surrogate pair are 200 UTF-16 units: still within the limit.
    ['a 100-code-point title of emoji', env({ references: [ref({ title: '😀'.repeat(100) })] })],
  ])('accepted: %s', (_label, payload) => {
    expect(validateItem(item(payload) as never).ok).toBe(true);
  });

  test.each([
    ['version 2', JSON.stringify({ v: 2, kind: 'text', text: { references: [ref()] } })],
    ['no text body', JSON.stringify({ v: 1, kind: 'text' })],
    ['text body not an object', env('メモ')],
    ['references not an array', env({ references: { noteId: 'n1' } })],
    ['references missing', env({})],
    ['eleven references', env({ references: Array.from({ length: 11 }, () => ref()) })],
    ['a non-string noteId', env({ references: [ref({ noteId: 7 })] })],
    ['an empty noteId', env({ references: [ref({ noteId: '' })] })],
    ['a missing title', env({ references: [{ noteId: 'n1' }] })],
    ['a non-string title', env({ references: [ref({ title: null })] })],
    ['a 101-character title', env({ references: [ref({ title: 'あ'.repeat(101) })] })],
    ['a non-string updatedAt', env({ references: [ref({ updatedAt: 1765000000000 })] })],
    ['an element that is not an object', env({ references: ['n1'] })],
    ['an unknown field in an element', env({ references: [ref({ excerpt: '本文' })] })],
    ['an unknown field in the text body', env({ references: [], card: {} })],
    ['an unknown top-level field', env({ references: [] }, { answer: {} })],
  ])('refused: %s', (_label, payload) => {
    expect(validateItem(item(payload) as never)).toEqual({ ok: false, code: 'invalid_payload' });
  });

  test('a card row keeps its own checks (an answer card is still accepted)', () => {
    const card = JSON.stringify({ v: 1, kind: 'answer', answer: { anything: true } });
    const r = validateItem({ ...item(card), kind: 'answer' } as never);
    expect(r.ok).toBe(true);
  });

  test('a non-string payload is refused', () => {
    expect(validateItem(item({ v: 1 }) as never)).toEqual({ ok: false, code: 'invalid_payload' });
  });
});
