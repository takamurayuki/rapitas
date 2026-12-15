/**
 * copilot-read-marks.test
 *
 * In the task consult chat a user line counts as read once her answer is
 * there — also when the chat is reloaded from its saved history.
 */
import { describe, it, expect } from 'vitest';
import { markRead, toHistoryMessages } from '../copilot-read-marks';

describe('toHistoryMessages', () => {
  it('marks the user lines her answer follows, not the last unanswered one', () => {
    const lines = toHistoryMessages([
      { id: 1, role: 'user', content: 'q1', createdAt: '' },
      { id: 2, role: 'assistant', content: 'a1', createdAt: '' },
      { id: 3, role: 'user', content: 'q2', createdAt: '' },
    ]);
    expect(lines.map((l) => l.readAs)).toEqual(['consult', undefined, undefined]);
  });
});

describe('toHistoryMessages — note references (nav78 §2.5)', () => {
  const REF = { noteId: 'n1', title: 'メモ', updatedAt: '2026-12-06T00:00:00.000Z' };

  it('gives a reply the references saved in its metadata', () => {
    const lines = toHistoryMessages([
      { id: 1, role: 'user', content: 'q', createdAt: '', metadata: '{}' },
      {
        id: 2,
        role: 'assistant',
        content: 'a',
        createdAt: '',
        metadata: JSON.stringify({ references: [REF] }),
      },
    ]);
    expect(lines[0].references).toBeUndefined();
    expect(lines[1].references).toEqual([REF]);
  });

  it.each(['{}', 'broken', undefined])('shows no chips for metadata %p', (metadata) => {
    const [line] = toHistoryMessages([
      { id: 2, role: 'assistant', content: 'a', createdAt: '', metadata },
    ]);
    expect(line.references).toBeUndefined();
  });
});

describe('markRead', () => {
  it('marks only that line', () => {
    const out = markRead(
      [
        { id: 'u1', role: 'user', content: 'a', createdAt: '' },
        { id: 'u2', role: 'user', content: 'b', createdAt: '' },
      ],
      'u2',
    );
    expect(out.map((l) => l.readAs)).toEqual([undefined, 'consult']);
  });
});
