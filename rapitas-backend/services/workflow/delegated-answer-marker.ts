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

/** The activation one kind of a mixed answer was delegated under. */
export interface KindActivation {
  category: string;
  activationId: string;
}

/** The mark of one delegated answer. */
export interface DelegationMarker {
  v: 1;
  /** Question kind the answer was delegated under; `mixed` when several. */
  category: string;
  /** Each kind of a `mixed` answer with its activation; absent otherwise. */
  kinds?: KindActivation[];
  /** The activation (one enable of the kind) the answer belongs to; `kinds[0]`'s when mixed. */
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

// NOTE: Same set as APPLICABLE_KINDS (delegation-policy.ts), repeated because this
// module imports nothing. A mixed answer is only delegated when it holds these.
const MIXED_KINDS = ['criteria_adoption', 'design_choice'];

/**
 * Whether a stored value names every kind of a mixed answer exactly once. A
 * list that drops, repeats or adds a kind would hide a bad outcome from that
 * kind's demotion, so it counts as unreadable.
 *
 * @param value - `kinds` of a mark or an audit record. / 印か監査記録の kinds
 * @returns True when the list can be trusted. / 信頼できれば true
 */
export function isKindActivations(value: unknown): value is KindActivation[] {
  if (!Array.isArray(value) || value.length !== MIXED_KINDS.length) return false;
  const list = value as (Partial<KindActivation> | null)[];
  return MIXED_KINDS.every((kind) =>
    list.some(
      (k) =>
        k?.category === kind && typeof k.activationId === 'string' && k.activationId.trim() !== '',
    ),
  );
}

/**
 * The activation under which one delegated answer counts for `kind`.
 *
 * @param entry - A mark or an audit record. / 印か監査記録
 * @param kind - Question kind. / 質問の種類
 * @returns The activation id, null when the answer does not count for the kind. / 起点、数えなければ null
 */
export function activationOfKind(entry: unknown, kind: string): string | null {
  const e = entry as Partial<Record<keyof DelegationMarker, unknown>> | null | undefined;
  if (e?.category === 'mixed') {
    if (!isKindActivations(e.kinds)) return null;
    return e.kinds.find((k) => k.category === kind)?.activationId ?? null;
  }
  return e?.category === kind && typeof e.activationId === 'string' ? e.activationId : null;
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
    Number.isSafeInteger(m.shadowActionId) &&
    (m.category === 'mixed' ? isKindActivations(m.kinds) : m.kinds === undefined)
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
