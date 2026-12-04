/**
 * evidence-types
 *
 * Shared types for ラピ's decision evidence (task 1606): the decision target,
 * one evidence item with its ref / date / relevance, conflict pairs and the
 * bundle handed to answering, drafting and status explanation.
 * NOT responsible for any logic.
 */

/** Which ラピ decision is gathering evidence. */
export type DecisionKind = 'question' | 'task_draft' | 'status' | 'coordination';

/** What the decision is about; drives the query text and the facet filter. */
export interface DecisionTarget {
  kind: DecisionKind;
  /** Question body / task title + description / status text. */
  text: string;
  themeId?: number | null;
  taskId?: number | null;
  /** Files the decision touches (plan declaration, question body paths). */
  files?: string[];
  /** Question kind (execution_continuation / spec_change / ...). */
  questionKind?: string | null;
  /** 判断に関係するゲート。 */
  gate?: 'verify' | 'diff_review' | 'ci' | 'presave';
  /** Point-in-time cut-off: only records that existed before it are used. */
  asOf?: Date;
  /** Answer transition to leave out (the answer being reproduced). */
  excludeTransitionId?: number;
}

/** Where an item came from; the ref prefix follows it. */
export type EvidenceSource = 'knowledge' | 'decision' | 'answer' | 'task' | 'episode';

/** Ref prefix per source (K- is the existing knowledge notation). */
export const REF_PREFIX: Readonly<Record<EvidenceSource, string>> = {
  knowledge: 'K',
  decision: 'D',
  answer: 'A',
  task: 'T',
  episode: 'E',
};

/** Relevance components, each 0..1. */
export interface RelevanceParts {
  relevance: number;
  vecRel: number;
  lexRel: number;
  facetRel: number;
}

/** One piece of evidence. */
export interface EvidenceItem extends RelevanceParts {
  /** `K-12`, `D-3`, `A-90`, `T-1500`, `E-7`. */
  ref: string;
  source: EvidenceSource;
  id: number;
  title: string;
  body: string;
  /** The date the item is shown with. */
  at: Date;
  /**
   * Time used to decide which side of a contradiction is newer, when it differs
   * from `at` (a supervisor lesson shows its own date but compares by updatedAt).
   */
  comparedAt?: Date;
  channel: 'vector' | 'lexical' | 'both' | 'none';
  /** Knowledge only: current validation state. */
  validationStatus?: string;
  /** Knowledge only: true for imported supervisor lessons. */
  supervisorLesson?: boolean;
}

/**
 * Knowledge entries linked by unresolved KnowledgeContradiction rows, shown
 * together as one slot. Every contradiction touching any member is part of the
 * group, so a decision is never taken on only some of them.
 */
export interface ConflictGroup {
  /** Unresolved contradictions inside the group, ascending. */
  contradictionIds: number[];
  /** Candidates first in rank order, then partners by id. */
  members: EvidenceItem[];
  /** Ref of the adopted (newest) member; null when a human must decide. */
  adoptedRef: string | null;
  needsHuman: boolean;
  /**
   * newer = adopted by updatedAt. The rest send the group to a person:
   * both_validated, same_time, adopted_below_floor (the newest side is not
   * relevant enough to adopt), discarded_link (a side discarded by keep_a /
   * keep_b is still linked by an unresolved contradiction).
   */
  reason:
    | 'newer'
    | 'both_validated'
    | 'same_time'
    | 'adopted_below_floor'
    | 'discarded_link'
    | 'resolution_uncertain';
}

/** A selection unit: one item, or a conflict group that counts as one slot. */
export type EvidenceUnit =
  | { kind: 'single'; item: EvidenceItem }
  | { kind: 'group'; group: ConflictGroup };

/** ok は候補あり、none は該当なし、unavailable は候補なしで取得障害あり。 */
export type EvidenceStatus = 'ok' | 'none' | 'unavailable';

/** Everything gathered for one decision. */
export interface EvidenceBundle {
  status: EvidenceStatus;
  units: EvidenceUnit[];
  /** True when any conflict group must go to a human. */
  needsHuman: boolean;
  /** Knowledge left out because a contradiction partner could not be read (never used alone). */
  withheld: string[];
  /** Refs of the contradiction partners that could not be read (missing, rejected, cut off). */
  missing: string[];
  /** Sources whose read failed; a failed `knowledge` read must not be taken as 根拠なし. */
  failedSources: Array<'knowledge' | 'decision' | 'answer' | 'task' | 'episode'>;
  /** Whether the `memory_recall_attempt` row was written (awaited, not assumed). */
  recorded: boolean;
  /** Rendered evidence (never empty: `根拠なし` / failure sentence). */
  text: string;
  belowFloor: number;
  droppedByLimit: number;
  droppedByChars: number;
}

/** Wire shape attached to API responses (copied by hand into the frontend). */
export interface EvidenceView {
  status: EvidenceStatus;
  needsHuman: boolean;
  items: Array<{
    ref: string;
    title: string;
    /** YYYY-MM-DD */
    date: string;
    relevance: number;
    stale: boolean;
    /** Conflict note, e.g. `新しい K-3 と食い違い・不採用`. */
    note: string | null;
  }>;
}
