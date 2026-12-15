/**
 * next-up-needs-action-log
 *
 * Records the 「要対応」 judgment of a picked task's card when it changes, with
 * the inputs it was computed from. Around a restart it records every change of
 * judgment. Logging only; it never changes the judgment.
 *
 * NOTE: The judgment is computed per request and kept nowhere. On 2026-12-08
 * 03:39〜03:42 1848 showed 要対応 across a restart, and no record could say
 * which branch had fired.
 */
import { createLogger } from '../../config/logger';
import type { NextUpWaitInput, NextUpWaitReason } from './next-up-wait-reason';

/** After a process start, changes of judgment are recorded for this long. */
export const RESTART_WINDOW_MS = 10 * 60_000;

/** The part of a logger the recorder uses. */
export interface NeedsActionLog {
  warn(obj: Record<string, unknown>, msg: string): void;
}

/** Records one judgment; call it for every picked task each time reasons are computed. */
export type NeedsActionRecorder = (input: NextUpWaitInput, reason: NextUpWaitReason | null) => void;

const iso = (ms: number | null | undefined) => (ms == null ? null : new Date(ms).toISOString());

/**
 * Create a recorder that remembers the last judgment of each task.
 *
 * @param log - Where records go (warn, so they reach the log file). / 記録先
 * @param uptimeMs - Milliseconds since the process started. / プロセス起動からの経過
 * @returns The recorder. / 記録する関数
 */
export function createNeedsActionRecorder(
  log: NeedsActionLog,
  uptimeMs: () => number,
): NeedsActionRecorder {
  const last = new Map<number, { kind: string; needsAction: boolean }>();
  return (input, reason) => {
    const kind = reason?.kind ?? 'executing';
    const needsAction = reason?.needsAction ?? false;
    const prev = last.get(input.taskId);
    if (prev && prev.kind === kind && prev.needsAction === needsAction) return;
    last.set(input.taskId, { kind, needsAction });

    const uptime = uptimeMs();
    const aroundRestart = input.restartWaitStartedAt != null || uptime < RESTART_WINDOW_MS;
    let msg: string;
    if (needsAction) msg = '[NextUpWait] Card needs action';
    else if (prev?.needsAction) msg = '[NextUpWait] Card needs action — cleared';
    else if (aroundRestart) msg = '[NextUpWait] Card wait reason changed around a restart';
    else return;

    log.warn(
      {
        taskId: input.taskId,
        kind,
        needsAction,
        previousKind: prev?.kind ?? null,
        previousNeedsAction: prev?.needsAction ?? null,
        since: reason?.since ?? null,
        ownItemStatus: input.ownItem?.status ?? null,
        ownItemUpdatedAt: iso(input.ownItem?.updatedAt),
        ownItemCreatedAt: iso(input.ownItem?.createdAt),
        lastAgentEndedAt: iso(input.lastAgentEndedAt),
        restartWaitStartedAt: iso(input.restartWaitStartedAt),
        holders: input.holders.map((h) => ({
          taskId: h.taskId,
          status: h.status ?? null,
          updatedAt: iso(h.updatedAt),
          executing: input.executingTaskIds.has(h.taskId),
        })),
        slotLimit: input.slotLimit,
        processUptimeMs: uptime,
        now: iso(input.now),
      },
      msg,
    );
  };
}

/** The process-wide recorder used by the card status read. */
export const recordNeedsActionJudgment: NeedsActionRecorder = createNeedsActionRecorder(
  createLogger('next-up-wait-reason'),
  () => process.uptime() * 1000,
);
