/**
 * delegated-answer-marker
 *
 * The mark an answer ラピ gave under delegation leaves on its transitions and
 * on the criteria change it causes, and the Prisma where-fragments the budget
 * window readers use to skip those rows. Pure; no I/O, so the protected budget
 * modules can import it without loading anything else.
 */

/** Key of the mark inside `WorkflowTransition.metadata`. */
export const DELEGATION_MARKER_KEY = 'rapiDelegation';
/** `actor` of a criteria write made by a delegated answer (`writeTaskCriteria`). */
export const DELEGATION_ACTIVITY_ACTOR = 'rapi:delegation';
/** `sourceLabel` of a delegated answer. */
export const DELEGATED_SOURCE_LABEL = 'ラピの委任回答';

/** The mark of one delegated answer. */
export interface DelegationMarker {
  v: 1;
  /** Question kind the answer was delegated under. */
  category: string;
  /** The activation (one enable of the kind) the answer belongs to. */
  activationId: string;
  /** `WorkflowTransition.id` of the pause that was answered. */
  pauseTransitionId: number;
  /** `AssistantAction.id` of the shadow row whose draft was applied. */
  shadowActionId: number;
}

// NOTE: Matched as a substring of the stored JSON (a String column). JSON.stringify
// writes no spaces, so the key is always followed directly by the colon.
const TRANSITION_NEEDLE = `"${DELEGATION_MARKER_KEY}":`;
const ACTIVITY_NEEDLE = `"actor":"${DELEGATION_ACTIVITY_ACTOR}"`;

/**
 * Transition rows that are not a delegated answer. `WorkflowTransition.metadata`
 * is a non-null column (default `{}`), so a plain NOT keeps every other row.
 */
export const notDelegatedTransition: { NOT: { metadata: { contains: string } } } = {
  NOT: { metadata: { contains: TRANSITION_NEEDLE } },
};

/**
 * Activity rows that are not a delegated criteria change. `ActivityLog.metadata`
 * is nullable and `NOT LIKE` on NULL is NULL in SQL, so null rows are kept explicitly.
 */
export const notDelegatedActivity: {
  OR: ({ metadata: null } | { NOT: { metadata: { contains: string } } })[];
} = {
  OR: [{ metadata: null }, { NOT: { metadata: { contains: ACTIVITY_NEEDLE } } }],
};

/**
 * Build the mark of one delegated answer.
 *
 * @param input - Kind, activation, pause and shadow row. / 種類・起点・停止・影の行
 * @returns The mark. / 印
 */
export function buildDelegationMarker(input: Omit<DelegationMarker, 'v'>): DelegationMarker {
  return { v: 1, ...input };
}

function isMarker(value: unknown): value is DelegationMarker {
  if (!value || typeof value !== 'object') return false;
  const m = value as Record<string, unknown>;
  return (
    m.v === 1 &&
    typeof m.category === 'string' &&
    m.category.length > 0 &&
    typeof m.activationId === 'string' &&
    m.activationId.length > 0 &&
    Number.isSafeInteger(m.pauseTransitionId) &&
    Number.isSafeInteger(m.shadowActionId)
  );
}

/**
 * Read the mark from a metadata value (the stored string or an object).
 *
 * @param metadata - `metadata` of a transition, or an answer's extra metadata. / メタデータ
 * @returns The mark, null when there is none, or `unparseable` when a mark is
 *   there but cannot be read. / 印、無ければ null、読めなければ unparseable
 */
export function parseDelegationMarker(metadata: unknown): DelegationMarker | 'unparseable' | null {
  let obj: unknown = metadata;
  if (typeof metadata === 'string') {
    if (!metadata.includes(TRANSITION_NEEDLE)) return null;
    try {
      obj = JSON.parse(metadata);
    } catch {
      return 'unparseable';
    }
  }
  if (!obj || typeof obj !== 'object') return null;
  const raw = (obj as Record<string, unknown>)[DELEGATION_MARKER_KEY];
  if (raw === undefined) return typeof metadata === 'string' ? 'unparseable' : null;
  return isMarker(raw) ? raw : 'unparseable';
}
