/**
 * note-references.test
 *
 * The references of a reply, from the chat response and from a saved history
 * row's metadata (nav78 design §2.5). Malformed input gives none, never throws.
 */
import { describe, it, expect } from 'vitest';
import { noteReferencesFromMetadata, parseNoteReferences } from '../note-references';

const REF = { noteId: 'n1', title: 'メモ', updatedAt: '2026-12-06T00:00:00.000Z' };

describe('parseNoteReferences', () => {
  it('keeps well-formed entries in order', () => {
    const other = { ...REF, noteId: 'n2' };
    expect(parseNoteReferences([REF, other])).toEqual([REF, other]);
  });

  it.each([undefined, null, 'x', 3, {}])('gives none for %p', (value) => {
    expect(parseNoteReferences(value)).toEqual([]);
  });

  it('skips malformed entries', () => {
    expect(parseNoteReferences([REF, { noteId: 1 }, { ...REF, noteId: '' }, null])).toEqual([REF]);
  });
});

describe('noteReferencesFromMetadata', () => {
  it('reads the references of a reply given notes', () => {
    expect(noteReferencesFromMetadata(JSON.stringify({ references: [REF] }))).toEqual([REF]);
  });

  it.each(['{}', 'not json', '[]', 'null', undefined, 42])('gives none for %p', (value) => {
    expect(noteReferencesFromMetadata(value)).toEqual([]);
  });
});
