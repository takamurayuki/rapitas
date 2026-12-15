/**
 * Post-verify state
 *
 * Decides the one coarse state (PR 準備中 / CI 待ち / 完了 and the delivery
 * variants) a task is in after its diff review passed. Pure: the caller reads
 * the records and memory and passes them in. Not responsible for words — see
 * delivery-table.ts for the table this indexes.
 */
import {
  DEFAULT_DELIVERY,
  DELIVERY_TABLE,
  POST_VERIFY_RUNNING,
  type LandingMode,
  type PostVerifyState,
} from './delivery-table';
import type { VerifySettleOutcome, VerifyStage, VerifyStageResult } from './stage-types';

/** What the state needs from a task's stage and settle records. */
export interface PostVerifyRecords {
  stages: ReadonlyArray<{
    stage: VerifyStage;
    result: VerifyStageResult | null;
    startedOrder: number;
    /** -1 while unfinished. */
    finishedOrder: number;
    /** Absent in records from before publications were numbered. */
    publicationId?: string;
  }>;
  settles: ReadonlyArray<{
    order: number;
    outcome: VerifySettleOutcome;
    delivery?: LandingMode;
    publicationId?: string;
  }>;
}

export interface PostVerifyInput {
  taskStatus: string;
  haltReason: string | null;
  /** The dispatch gate; `pending` is the diff review itself. */
  gate: 'pending' | 'held' | null;
  /** The diff review of the current verify.md passed (in-process memory). */
  decided: boolean;
  /** A publication or stage is running in this process. */
  live: boolean;
  /** The newest running publication's id, when this process knows it. */
  livePublicationId?: string | null;
  /** Null when the records could not be read. */
  records: PostVerifyRecords | null;
  /** The delivery of the running publication, when this process decided it. */
  delivery: LandingMode | null;
  awaitingCi: boolean;
}

/** The state and whether the UI should show a working mark. */
export interface PostVerify {
  state: PostVerifyState;
  running: boolean;
}

const STOPPED: ReadonlySet<VerifyStageResult> = new Set([
  'failed',
  'stopped',
  'held',
  'interrupted',
]);

const pack = (state: PostVerifyState): PostVerify => ({
  state,
  running: POST_VERIFY_RUNNING[state],
});

// An unknown delivery (a newer record read by older code) reads as the default.
const rowOf = (mode: LandingMode | null | undefined) =>
  DELIVERY_TABLE[mode ?? DEFAULT_DELIVERY] ?? DELIVERY_TABLE[DEFAULT_DELIVERY];

/**
 * First matching rule wins (plan, 判定順 1-13). While a publication is live its
 * own records decide and settle records are ignored: they end an earlier
 * publication. Null means 'not in the post-verify work, or it stopped'.
 *
 * @param input - Everything read by the caller / 呼び出し側が読んだ材料
 * @returns The state, or null / 状態
 */
export function derivePostVerifyState(input: PostVerifyInput): PostVerify | null {
  const { taskStatus, haltReason, gate, decided, live, records, awaitingCi } = input;
  if (taskStatus === 'done') return pack('done');
  if (taskStatus === 'cancelled') return null;
  if (haltReason) return null;
  if (gate === 'held' || (gate === 'pending' && !decided)) return null;

  const stages = records?.stages ?? [];
  const settles = records?.settles ?? [];
  const lastSettleOrder = Math.max(-1, ...settles.map((s) => s.order));

  if (live) {
    // The current publication's stages: its own id, or unnumbered records that began
    // after the last settle (old records, or work outside a numbered publication).
    const cur = stages.filter((s) =>
      s.publicationId
        ? s.publicationId === input.livePublicationId
        : s.startedOrder > lastSettleOrder,
    );
    const running = cur
      .filter((s) => s.result === null)
      .sort((a, b) => b.startedOrder - a.startedOrder);
    if (running[0]?.stage === 'diff_review') return null;
    const stopped = cur.filter((s) => s.result !== null && STOPPED.has(s.result));
    const stoppedAt = Math.max(-1, ...stopped.map((s) => s.finishedOrder));
    if (stoppedAt >= 0 && !cur.some((s) => s.startedOrder > stoppedAt)) return null;
    const row = rowOf(input.delivery);
    if (cur.some((s) => s.stage === 'pr_creation' && s.result === 'passed')) {
      return pack(row.afterPrCreated);
    }
    return pack(row.inFlight);
  }

  const lastSettle = settles.find((s) => s.order === lastSettleOrder);
  if (lastSettle && !stages.some((s) => s.startedOrder > lastSettle.order)) {
    if (lastSettle.outcome !== 'passed') return null;
    return pack(rowOf(lastSettle.delivery ?? input.delivery).afterSettle);
  }
  const since = stages.filter((s) => s.startedOrder > lastSettleOrder);
  if (since.some((s) => s.stage === 'diff_review' && s.result === null)) return null;
  const stoppedAt = Math.max(
    -1,
    ...since.filter((s) => s.result !== null && STOPPED.has(s.result)).map((s) => s.finishedOrder),
  );
  if (stoppedAt >= 0 && !since.some((s) => s.startedOrder > stoppedAt)) return null;
  if (decided) return pack(rowOf(input.delivery).inFlight);
  if (awaitingCi) return pack(rowOf(input.delivery).afterSettle);
  return null;
}
