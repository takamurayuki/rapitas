/**
 * parked-mark
 *
 * The "parked" mark of a queue item (task 1600): a task held before its
 * implementer gives its theme slot back, and its `queued` WorkflowQueueItem
 * carries `{"parked":{…}}` in `result` so it is neither counted, dispatched nor
 * treated as a running peer. This module only builds, parses and judges the
 * mark; it imports nothing so repository-peers.ts can use it without a cycle.
 * Not responsible for reading or writing the DB (see parked-item.ts).
 */

/** Why a task was parked. */
export type ParkKind =
  | 'overlap'
  | 'recheck'
  | 'dependency'
  | 'operator'
  | 'approval'
  | 'decision'
  | 'visual_direction';

// NOTE: 'approval' (task 1736) — a plan waiting for a human gives its slot back and waits here.
const PARK_KINDS: ReadonlyArray<ParkKind> = [
  'overlap',
  'recheck',
  'dependency',
  'operator',
  'approval',
  // Task 1595: a selected, not yet dequeued task that came to wait on a human.
  'decision',
  // Task 2061: another screen task of the theme asks for the visual direction.
  'visual_direction',
];

/** Every parked mark starts with this; buildParkResult keeps `parked` the first key. */
export const PARK_RESULT_PREFIX = '{"parked":';

/**
 * Keys that may stay beside the mark (task 1700). Allow-list on purpose: any other
 * state in `result` (a CI repair admission, yield or continuation) forbids parking.
 * `ciRepairBoundaryPhase` is written by every acquisition (claimAdvance).
 */
const CARRIED_KEYS: ReadonlyArray<string> = ['ciRepairBoundaryPhase'];

/**
 * Keys a CI repair park may also keep, so the same repair round resumes (task 1785;
 * overlap waits since task 1877). Every reader of these keys skips a parked item.
 */
const CI_REPAIR_CARRIED_KEYS: ReadonlyArray<string> = [
  'ciRepairAdmission',
  'ciRepairYield',
  'ciRepairContinuation',
];

/** Waits that end without a human, so a CI repair may sit them out. */
const CI_REPAIR_PARK_KINDS: ReadonlyArray<ParkKind> = ['dependency', 'recheck', 'overlap'];

/** Repair entries stamped when parked: the item gave its slot back (task 1877). */
const SLOT_RETURNING_KEYS: ReadonlyArray<string> = ['ciRepairAdmission', 'ciRepairContinuation'];

/** Facts needed to decide when the wait ends. */
export interface ParkMark {
  kind: ParkKind;
  /** Tasks the parked task waits on (recheck opponents, prerequisites). / 待つ相手のタスク */
  peerTaskIds: number[];
  /** Open auto-PRs the parked task waits on (overlap). / 待つ相手のPR */
  peerPrNumbers: number[];
  /** Overlapping files, for the record only. / 重なったファイル */
  files: string[];
  /** ISO time the wait started. / 待機開始 */
  since: string;
  /** ISO time the wait ends regardless (overlap ceiling, operator release), or null. / 期限 */
  until: string | null;
  /** Human-readable reason. / 理由 */
  reason: string;
}

/** What the caller read to judge a mark; an absent field means "could not read". */
export interface ParkHoldInputs {
  now: Date;
  /** Tasks currently active as recheck opponents (loadRecheckPeerTaskIds). */
  activePeerTaskIds?: ReadonlySet<number>;
  /** PR numbers still `open`. */
  openPrNumbers?: ReadonlySet<number>;
  /** Number of unfinished prerequisites of the parked task. */
  openPrerequisiteCount?: number;
  /** The parked task's workflowStatus (approval waits); null when the task is gone. */
  workflowStatus?: string | null;
  /** Whether the parked task still waits on a human (decision waits). */
  decisionPending?: boolean;
  /** Whether the asking task still waits (visual_direction waits). */
  visualQuestionPending?: boolean;
}

/** A stored result as a plain JSON object, or null when it is not one. */
function resultObject(result: string | null | undefined): Record<string, unknown> | null {
  if (!result) return null;
  try {
    const parsed: unknown = JSON.parse(result);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    // Unreadable: the caller treats it as state that must not be overwritten.
    return null;
  }
}

/**
 * The state stored beside the mark: every key of a result except `parked`.
 *
 * @param result - WorkflowQueueItem.result / 保存値
 * @returns The other keys; empty for null or unreadable values / 印以外のキー
 */
export function carriedResultKeys(result: string | null | undefined): Record<string, unknown> {
  const rest = { ...resultObject(result) };
  delete rest.parked;
  return rest;
}

/**
 * Whether a mark may be written over this result without losing state.
 *
 * @param result - WorkflowQueueItem.result / 保存値
 * @param kind - Kind of the mark to be written; dependency and overlap waits also keep CI repair
 *   state / 印の種類
 * @returns True for null, or an object holding only `parked` and carried keys / park 可なら true
 */
export function isParkableResult(result: string | null, kind?: ParkKind): boolean {
  if (result === null) return true;
  const keys = Object.keys(resultObject(result) ?? {});
  const allowed =
    kind && CI_REPAIR_PARK_KINDS.includes(kind)
      ? [...CARRIED_KEYS, ...CI_REPAIR_CARRIED_KEYS]
      : CARRIED_KEYS;
  return keys.length > 0 && keys.every((k) => k === 'parked' || allowed.includes(k));
}

/**
 * Serialise a mark for WorkflowQueueItem.result.
 *
 * @param mark - Mark to store / 保存する印
 * @param carried - State to keep beside the mark / 印と一緒に残す値
 * @returns JSON string starting with PARK_RESULT_PREFIX / 保存用の文字列
 */
export function buildParkResult(mark: ParkMark, carried: Record<string, unknown> = {}): string {
  const rest = { ...carried };
  delete rest.parked;
  for (const key of SLOT_RETURNING_KEYS) {
    const entry = rest[key];
    // Written here so it survives whichever path later clears the mark.
    if (entry && typeof entry === 'object') rest[key] = { ...entry, slotReturned: true };
  }
  // `parked` must stay the first key: readers match PARK_RESULT_PREFIX.
  return JSON.stringify({ parked: mark, ...rest });
}

/**
 * The result to store once the mark is cleared.
 *
 * @param result - Parked result / 印の付いた保存値
 * @returns The carried state, or null when there is none / 残りの値か null
 */
export function buildUnparkedResult(result: string): string | null {
  const rest = carriedResultKeys(result);
  return Object.keys(rest).length > 0 ? JSON.stringify(rest) : null;
}

const numbers = (v: unknown): number[] =>
  Array.isArray(v) ? v.filter((n): n is number => typeof n === 'number') : [];

/**
 * Parse a stored result; anything that is not a well-formed mark is null.
 *
 * @param result - WorkflowQueueItem.result / 保存値
 * @returns The mark, or null / 印または null
 */
export function parseParkResult(result: string | null | undefined): ParkMark | null {
  if (!result || !result.startsWith(PARK_RESULT_PREFIX)) return null;
  try {
    const raw = (JSON.parse(result) as { parked?: Record<string, unknown> }).parked;
    if (!raw || !PARK_KINDS.includes(raw.kind as ParkKind) || typeof raw.since !== 'string') {
      return null;
    }
    return {
      kind: raw.kind as ParkKind,
      peerTaskIds: numbers(raw.peerTaskIds),
      peerPrNumbers: numbers(raw.peerPrNumbers),
      files: Array.isArray(raw.files) ? raw.files.filter((f) => typeof f === 'string') : [],
      since: raw.since,
      until: typeof raw.until === 'string' ? raw.until : null,
      reason: typeof raw.reason === 'string' ? raw.reason : '',
    };
  } catch {
    return null;
  }
}

/**
 * Whether a result carries a parked mark (prefix only, cheap for hot paths).
 *
 * @param result - WorkflowQueueItem.result / 保存値
 * @returns True when parked / 待機の印があれば true
 */
export function isParkedResult(result: string | null | undefined): boolean {
  return typeof result === 'string' && result.startsWith(PARK_RESULT_PREFIX);
}

/**
 * Whether the parked task must keep waiting. Unreadable inputs keep it waiting.
 *
 * @param mark - Stored mark / 保存した印
 * @param inputs - What the caller read / 判定の材料
 * @returns True while the wait still holds / まだ待つなら true
 */
export function isParkStillHeld(mark: ParkMark, inputs: ParkHoldInputs): boolean {
  const now = inputs.now.getTime();
  const beforeUntil = mark.until == null || now < Date.parse(mark.until);
  switch (mark.kind) {
    case 'recheck':
      if (!inputs.activePeerTaskIds) return true;
      return mark.peerTaskIds.some((id) => inputs.activePeerTaskIds!.has(id));
    case 'overlap':
      if (!beforeUntil) return false;
      if (!inputs.openPrNumbers) return true;
      return mark.peerPrNumbers.some((n) => inputs.openPrNumbers!.has(n));
    case 'dependency':
      return inputs.openPrerequisiteCount == null || inputs.openPrerequisiteCount > 0;
    case 'operator':
      return mark.until != null && beforeUntil;
    case 'approval':
      // Approved, revised or turned into a question all leave plan_created; a rejection does not.
      if (inputs.workflowStatus === undefined) return true;
      return inputs.workflowStatus === 'plan_created';
    case 'decision':
      // Only a positive "nothing to decide" ends the wait.
      return inputs.decisionPending !== false;
    case 'visual_direction':
      return inputs.visualQuestionPending !== false;
  }
}
