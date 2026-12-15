/**
 * note-references
 *
 * The notes ラピ was given for one reply (nav78 design §2.5), as the backend
 * returns them in `POST /copilot/chat`'s `references` and stores them in
 * `CopilotMessage.metadata`. Parsing is tolerant: anything malformed yields
 * no references, never an error. Not responsible for drawing — see
 * NoteReferenceChips.
 */

/** One note passed to the model for a reply. */
export interface NoteReference {
  noteId: string;
  title: string;
  /** ISO-8601 update time of the note when it was passed. */
  updatedAt: string;
}

function isReference(value: unknown): value is NoteReference {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.noteId === 'string' &&
    v.noteId !== '' &&
    typeof v.title === 'string' &&
    typeof v.updatedAt === 'string'
  );
}

/**
 * The references in a response field; malformed entries are skipped.
 *
 * @param value - `references` as received / 受け取った references
 * @returns The well-formed references / 正しい形の出典
 */
export function parseNoteReferences(value: unknown): NoteReference[] {
  return Array.isArray(value) ? value.filter(isReference) : [];
}

/**
 * The references stored on a history row's `metadata` (a JSON string, `"{}"`
 * when the reply was given no notes). An unreadable value gives none.
 *
 * @param metadata - The row's metadata column / 履歴行の metadata
 * @returns The references / 出典
 */
export function noteReferencesFromMetadata(metadata: unknown): NoteReference[] {
  if (typeof metadata !== 'string') return [];
  try {
    const parsed: unknown = JSON.parse(metadata);
    if (typeof parsed !== 'object' || parsed === null) return [];
    return parseNoteReferences((parsed as { references?: unknown }).references);
  } catch {
    return [];
  }
}
