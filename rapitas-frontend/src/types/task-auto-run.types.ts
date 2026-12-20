/**
 * task-auto-run.types
 *
 * The auto-run fields of a Task, split out of task.types.ts (file size).
 * `Task` includes them by intersection, so its shape is unchanged.
 */
import type { PostVerifyPayload } from '@/types/verify-delivery';
import type { CardStage } from './verify-stage.types';

/** A CI repair hold. repairTaskId is the repair task, null when unknown. */
export type CiRepairHold = { repairTaskId: number | null };

/** What a picked-but-not-started task waits for (server: next-up-wait-reason.ts). */
export type NextUpWaitKind =
  | 'slot_full'
  | 'restart_wait'
  | 'preparing'
  | 'between_phases'
  | 'post_save'
  | 'awaiting_approval'
  | 'dispatch_pending'
  | 'unknown';

/** Why a 「次に着手」 task has not started, and whether a person should step in. */
export type NextUpWaitReason = {
  kind: NextUpWaitKind;
  /** Only for `post_save`: `pending` = diff review running, `checking` = review passed. */
  reviewStage?: 'pending' | 'checking';
  /** Tasks whose work it waits on. */
  blockingTaskIds: number[];
  /** When the wait began (ISO), or null when unknown. */
  since: string | null;
  /** True when waiting will not resolve it by itself. */
  needsAction: boolean;
};

/** Auto-run opt-out and the server-computed card flags of one task. */
export type TaskAutoRunFlags = {
  /**
   * User-set exclusion from auto-run task selection. Unrelated to
   * workflowDisabled — the task still runs its normal workflow phases when
   * executed manually, it is just never auto-picked. Freely toggleable at
   * any status.
   */
  autoRunExcluded?: boolean | null;
  /**
   * True when this exact task is the theme's current auto-run pick right
   * now (batched server-side — see attachAutoRunCardStatus). An agent may
   * not actually be dispatched yet (e.g. an overlap-guard hold); pair with
   * the live execution-state store to tell "next up, still waiting" apart
   * from "actually running".
   */
  autoRunCurrent?: boolean;
  /**
   * True when the task is eligible for auto-run selection and its theme is
   * running, but it isn't the current pick yet — waiting its turn behind
   * other tasks.
   */
  autoRunQueued?: boolean;
  /**
   * True when this task is the current pick but other tasks' agents fill
   * every global slot — it waits its turn instead of starting.
   */
  autoRunWaitingForSlot?: boolean;
  /**
   * True while the task is parked for CI / its required merge; the three
   * flags above are then false.
   */
  autoRunAwaitingCi?: boolean;
  /** True while auto-run being off holds the merge. */
  autoRunMergeHeld?: boolean;
  /** Set while the task is parked because a CI repair took its slot. */
  autoRunCiRepairHold?: CiRepairHold | null;
  /**
   * Why the current pick has not started; null while it executes or is not picked.
   * An `awaiting_approval` reason is also set on tasks that hold no slot.
   */
  autoRunWaitReason?: NextUpWaitReason | null;
  /** The post-verify step running right now; auto-run need not have picked the task. */
  publicationStage?: CardStage | null;
  /** The coarse state after the diff review passed (verify-delivery.ts), or null. */
  postVerify?: PostVerifyPayload;
};
