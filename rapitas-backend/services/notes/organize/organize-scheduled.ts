/**
 * OrganizeScheduled
 *
 * The scheduled trigger of the folder organizer (nav78 §3.4 定期, §3.5): one
 * step of the hourly notes job. For every workspace that has a settings row,
 * inside that workspace's context:
 *
 * 1. `noteOrganizeScheduledEnabled` must be on (off by default, Q2 = (b));
 *    otherwise nothing happens — no run record either.
 * 2. The shared in-process guard must be free (a manual run in progress
 *    makes this tick skip the workspace, with no record).
 * 3. The thinning of §3.5 定期実行の間引き must allow it (see
 *    scheduledRunDecision); manual runs are never counted.
 * 4. Then stage 2's run itself, with trigger = 'scheduled'.
 *
 * One workspace's failure never stops the others (like the job's steps).
 * Not responsible for the run itself — see organize-run.
 */
import { createLogger } from '../../../config/logger';
import type { PrismaInstance } from '../note-record';
import { inWorkspaceOf } from '../placement/placement-scope';
import { SCHEDULED_FAILURE_LIMIT, SCHEDULED_INTERVAL_MS, STALE_RUN_MS } from './organize-config';
import { tryStartOrganize } from './organize-guard';
import type { FolderNamer } from './organize-naming';
import { runNoteOrganize } from './organize-run';
import { isNoteOrganizeScheduledEnabled } from './organize-schedule-setting';

const logger = createLogger('notes:organize:scheduled');

/** A scheduled run row as the thinning reads it. */
export interface ScheduledRunRow {
  status: string;
  startedAt: Date;
  finishedAt: Date | null;
}

/** What one tick does for one workspace. */
export type ScheduledOutcome =
  | 'ran'
  | 'disabled'
  | 'running'
  | 'throttled'
  | 'failure_limit'
  | 'error';

/** Knobs a caller (or a test) may set. */
export interface ScheduledOrganizeOptions {
  /** The tick's clock (tests move it across the 24-hour window). */
  now?: () => Date;
  /** The folder namer (tests replace the model with a fixed name). */
  nameFolder?: FolderNamer;
}

/** A row's status as the judgements read it: a stale or unknown status is failed (§3.5). */
function effectiveStatus(row: ScheduledRunRow, now: Date): string {
  if (row.status === 'running') {
    const stale =
      !row.finishedAt && now.getTime() - new Date(row.startedAt).getTime() > STALE_RUN_MS;
    return stale ? 'failed' : 'running';
  }
  return row.status === 'succeeded' || row.status === 'partial' ? row.status : 'failed';
}

/**
 * The thinning of §3.5 定期実行の間引き over one workspace's scheduled runs,
 * all measured from each run's `startedAt`.
 *
 * - A succeeded / partial scheduled run started 24 hours ago or less → no
 *   run (§4.3-1: no run within 24 hours, exactly 24 included; the first
 *   tick past them runs).
 * - SCHEDULED_FAILURE_LIMIT or more failed scheduled runs started less than
 *   24 hours ago → no run. The window thus lasts until 24 hours after the
 *   oldest of those failures, when it drops out of the count.
 * - Failed runs never start the 24 hours; manual runs are not passed in.
 *
 * @param rows - The workspace's scheduled runs (any period; older ones are ignored) / 定期実行の記録
 * @param now - The tick's time / 判定時刻
 * @returns 'run', or why not / 実行するか、しない理由
 */
export function scheduledRunDecision(
  rows: ScheduledRunRow[],
  now: Date,
): 'run' | 'throttled' | 'failure_limit' {
  const elapsed = (r: ScheduledRunRow) => now.getTime() - new Date(r.startedAt).getTime();
  // NOTE: The two bounds differ on purpose (exactly 24 hours: a success still
  // holds, a failure has left the window) — see the doc comment above.
  const holds = rows.some((r) => {
    const s = effectiveStatus(r, now);
    return (s === 'succeeded' || s === 'partial') && elapsed(r) <= SCHEDULED_INTERVAL_MS;
  });
  if (holds) return 'throttled';
  const failed = rows.filter(
    (r) => elapsed(r) < SCHEDULED_INTERVAL_MS && effectiveStatus(r, now) === 'failed',
  ).length;
  return failed >= SCHEDULED_FAILURE_LIMIT ? 'failure_limit' : 'run';
}

async function recentScheduledRuns(
  db: PrismaInstance,
  workspaceId: number | null,
  now: Date,
): Promise<ScheduledRunRow[]> {
  return (await db.noteOrganizeRun.findMany({
    where: {
      workspaceId,
      trigger: 'scheduled',
      // gte: a success started exactly 24 hours ago still holds (scheduledRunDecision).
      startedAt: { gte: new Date(now.getTime() - SCHEDULED_INTERVAL_MS) },
    },
    select: { status: true, startedAt: true, finishedAt: true },
  })) as ScheduledRunRow[];
}

async function organizeOne(
  db: PrismaInstance,
  workspaceId: number | null,
  options: ScheduledOrganizeOptions,
): Promise<ScheduledOutcome> {
  if (!(await isNoteOrganizeScheduledEnabled(db))) return 'disabled';
  const release = tryStartOrganize(workspaceId);
  if (!release) return 'running';
  try {
    const now = (options.now ?? (() => new Date()))();
    const decision = scheduledRunDecision(await recentScheduledRuns(db, workspaceId, now), now);
    if (decision !== 'run') return decision;
    // A plan failure is already recorded as a failed scheduled run, which the
    // thinning counts; it only has to not escape this workspace.
    await runNoteOrganize(db, {
      trigger: 'scheduled',
      now: options.now,
      nameFolder: options.nameFolder,
    });
    return 'ran';
  } finally {
    release();
  }
}

/**
 * One scheduled step over every workspace that has a settings row (a
 * workspace without one is off by default and has nothing to run).
 *
 * @param db - The client, used without a workspace scope / スコープなしのクライアント
 * @param options - Clock and namer / 時計・命名
 * @returns Workspace → what this tick did there ('null' = NULL partition) / ワークスペースごとの結果
 */
export async function runScheduledNoteOrganize(
  db: PrismaInstance,
  options: ScheduledOrganizeOptions = {},
): Promise<Map<number | null, ScheduledOutcome>> {
  // NOTE: Only workspaceId is selected, so a client generated before the
  // setting column existed can still list the workspaces.
  const rows = (await db.userSettings.findMany({
    select: { workspaceId: true },
  })) as { workspaceId: number | null }[];
  const workspaces = [...new Set(rows.map((r) => r.workspaceId ?? null))];
  const outcomes = new Map<number | null, ScheduledOutcome>();
  for (const workspaceId of workspaces) {
    let outcome: ScheduledOutcome;
    try {
      outcome = await inWorkspaceOf(workspaceId, () => organizeOne(db, workspaceId, options));
    } catch (err) {
      logger.warn({ err, workspaceId }, 'scheduled folder organize failed; the next tick retries');
      outcome = 'error';
    }
    outcomes.set(workspaceId, outcome);
  }
  const ran = [...outcomes.values()].filter((o) => o === 'ran').length;
  if (ran > 0) logger.info({ ran }, 'scheduled folder organize');
  return outcomes;
}
