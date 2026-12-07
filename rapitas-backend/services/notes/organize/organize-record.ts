/**
 * OrganizeRecord
 *
 * NoteOrganizeRun, the one row each folder-organizer run writes (nav78 §3.5
 * 実行の記録): created as `running` before anything else, finished with the
 * result and counts, and read back as the latest run for the notes screen
 * (`GET /notes/organize/runs`). A `running` row older than an hour with no
 * finishedAt (the process stopped mid-run) reads as `failed`.
 *
 * The summary holds error kinds and counts only — never a note's title or body.
 *
 * Not responsible for the run itself — see organize-run.
 */
import type { PrismaInstance } from '../note-record';
import {
  ORGANIZE_DEFERRED_REASONS,
  STALE_RUN_MS,
  type OrganizeDeferredReason,
  type OrganizeRunStatus,
  type OrganizeTrigger,
} from './organize-config';
import { isOrganizeRunStatus, isOrganizeTrigger } from './organize-config.guards.generated';

/** Carry-over reason → note count; only reasons that occurred are present. */
export type DeferredReasons = Partial<Record<OrganizeDeferredReason, number>>;

/** The counts a run finishes with. */
export interface RunOutcome {
  status: Exclude<OrganizeRunStatus, 'running'>;
  movedCount: number;
  createdFolders: number;
  skippedCount: number;
  failedCount: number;
  deferredReasons: DeferredReasons;
  errorSummary: string | null;
}

/** A run as the API returns it. */
export interface OrganizeRunView {
  id: number;
  trigger: OrganizeTrigger;
  status: OrganizeRunStatus;
  movedCount: number;
  createdFolders: number;
  skippedCount: number;
  failedCount: number;
  deferredCount: number;
  deferredReasons: DeferredReasons;
  errorSummary: string | null;
  startedAt: Date;
  finishedAt: Date | null;
}

interface RunRow extends Omit<OrganizeRunView, 'deferredReasons' | 'trigger' | 'status'> {
  trigger: string;
  status: string;
  deferredReasons: string;
}

/**
 * The sum the record stores as deferredCount (always the sum of the reasons).
 *
 * @param reasons - Reason → count / 理由ごとの件数
 * @returns The total / 合計
 */
export function deferredTotal(reasons: DeferredReasons): number {
  return Object.values(reasons).reduce((sum, n) => sum + (n ?? 0), 0);
}

/**
 * Start a run's record.
 *
 * @param db - Client / クライアント
 * @param workspaceId - The workspace / ワークスペース
 * @param trigger - manual or scheduled / 契機
 * @param startedAt - The run's clock / 開始時刻
 * @returns The run id / 実行ID
 */
export async function createRunRecord(
  db: PrismaInstance,
  workspaceId: number | null,
  trigger: OrganizeTrigger,
  startedAt: Date,
): Promise<number> {
  const row = (await db.noteOrganizeRun.create({
    data: { workspaceId, trigger, status: 'running', startedAt },
    select: { id: true },
  })) as { id: number };
  return row.id;
}

/**
 * Finish a run's record with its outcome.
 *
 * @param db - Client / クライアント
 * @param runId - The run / 実行ID
 * @param outcome - Status and counts / 結果と件数
 * @param finishedAt - The run's clock / 終了時刻
 */
export async function finishRunRecord(
  db: PrismaInstance,
  runId: number,
  outcome: RunOutcome,
  finishedAt: Date,
): Promise<void> {
  const { deferredReasons, ...rest } = outcome;
  await db.noteOrganizeRun.updateMany({
    where: { id: runId },
    data: {
      ...rest,
      deferredCount: deferredTotal(deferredReasons),
      deferredReasons: JSON.stringify(deferredReasons),
      finishedAt,
    },
  });
}

function parseReasons(raw: string): DeferredReasons {
  const out: DeferredReasons = {};
  try {
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== 'object') return out;
    for (const key of ORGANIZE_DEFERRED_REASONS) {
      const n = (value as Record<string, unknown>)[key];
      if (typeof n === 'number' && n > 0) out[key] = n;
    }
  } catch {
    // An unreadable column reads as no reasons; deferredCount still says how many.
  }
  return out;
}

/**
 * The workspace's latest run, as the notes screen shows it.
 *
 * @param db - Client / クライアント
 * @param workspaceId - The workspace / ワークスペース
 * @param now - The clock, for the stale-running rule / 現在時刻
 * @returns The run, or null when none ran yet / 最新の実行（無ければ null）
 */
export async function latestRun(
  db: PrismaInstance,
  workspaceId: number | null,
  now: Date = new Date(),
): Promise<OrganizeRunView | null> {
  const row = (await db.noteOrganizeRun.findFirst({
    where: { workspaceId },
    orderBy: [{ startedAt: 'desc' }, { id: 'desc' }],
  })) as RunRow | null;
  if (!row) return null;
  const stale =
    row.status === 'running' &&
    !row.finishedAt &&
    now.getTime() - new Date(row.startedAt).getTime() > STALE_RUN_MS;
  return {
    id: row.id,
    trigger: isOrganizeTrigger(row.trigger) ? row.trigger : 'manual',
    status: stale ? 'failed' : isOrganizeRunStatus(row.status) ? row.status : 'failed',
    movedCount: row.movedCount,
    createdFolders: row.createdFolders,
    skippedCount: row.skippedCount,
    failedCount: row.failedCount,
    deferredCount: row.deferredCount,
    deferredReasons: parseReasons(row.deferredReasons),
    errorSummary: stale ? (row.errorSummary ?? 'stale_running') : row.errorSummary,
    startedAt: row.startedAt,
    finishedAt: row.finishedAt,
  };
}
