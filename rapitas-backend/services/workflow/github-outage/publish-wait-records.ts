/**
 * github-outage/publish-wait-records
 *
 * The DB record of "this task's publication waits for GitHub" and the two predicates every reader
 * uses (task 1732). `open` — the newest of wait / closed is a wait: nothing may merge or complete
 * the task. `parked` — open AND the task is still in the shape the wait left it: it is not
 * selected or started, and the resume loop owns it. A bounce, a block or a manual status change
 * ends `parked` (the task runs again) but not `open` (only a publication closes that).
 * Not responsible for deciding to wait (publish-wait.ts) or for resuming (publish-resume.ts).
 *
 * NOTE: The client is a parameter — callers pass their own, so no reader pulls in a second database
 * module. A client without a `workflowTransition` model (partial test doubles) has no wait.
 */
import { createLogger } from '../../../config/logger';
import { AWAITING_REQUIRED_MERGE_CAUSE } from '../awaiting-ci';
import {
  PUBLISH_OUTAGE_CLOSED_CAUSE,
  PUBLISH_OUTAGE_WAIT_CAUSE,
  RECORD_ONLY_TRANSITION_CAUSES,
} from '../record-only-causes';
import type { ReviewHoldDetails } from '../review-hold';
import type { PublishBinding } from '../publish/workflow-auto-commit-binding';
import { clearPublishWaitDisplay, setPublishWaitDisplay } from './state';

const log = createLogger('workflow:publish-wait');

/** What a waiting review override needs to publish again exactly what the human approved. */
export interface OverrideWaitMeta {
  binding: PublishBinding;
  hold: ReviewHoldDetails;
  /** Tree of the commit that failed to publish; null when it could not be read. */
  committedTreeIdentity?: string | null;
}

/** Metadata of a `publish_outage_wait` transition. */
export interface PublishWaitMeta {
  /** `verify`: after verification. `ci_repair`: the fix push before the verifier. */
  stage: 'verify' | 'ci_repair';
  /** Task.workflowStatus when recorded. */
  workflowStatus: string | null;
  source: string;
  error?: string;
  override?: OverrideWaitMeta;
}

/** The wait that currently holds a task. */
export interface OpenPublishWait {
  id: number;
  taskId: number;
  createdAt: Date;
  metadata: PublishWaitMeta;
}

// NOTE: `any` is avoided on purpose; the three callers' clients differ only in generics.
/** The parts of a Prisma client this module reads and writes. */
export interface PublishWaitDb {
  workflowTransition?: {
    findFirst?: (args: never) => PromiseLike<unknown>;
    create?: (args: never) => PromiseLike<unknown>;
  };
  task?: { findUnique?: (args: never) => PromiseLike<unknown> };
}

interface Row {
  id: number;
  cause: string;
  createdAt: Date;
  metadata: string | null;
}

type Query = (args: unknown) => Promise<unknown>;

function finder(db: unknown): Query | null {
  const model = (db as PublishWaitDb).workflowTransition;
  const fn = model?.findFirst as unknown as Query | undefined;
  return typeof fn === 'function' ? (args) => fn.call(model, args) as Promise<unknown> : null;
}

function parseMeta(raw: string | null): PublishWaitMeta {
  const fallback: PublishWaitMeta = { stage: 'verify', workflowStatus: null, source: 'unknown' };
  try {
    return { ...fallback, ...(JSON.parse(raw ?? '{}') as Partial<PublishWaitMeta>) };
  } catch {
    return fallback;
  }
}

/**
 * The wait that is open for a task.
 *
 * @param db - Prisma client / Prismaクライアント
 * @param taskId - Task id / タスクID
 * @returns The open wait, or null / 開いている待ち（無ければ null）
 * @throws When the transition log cannot be read / 読めない場合
 */
export async function readOpenPublishWait(
  db: unknown,
  taskId: number,
): Promise<OpenPublishWait | null> {
  const find = finder(db);
  if (!find) return null;
  const row = (await find({
    where: { taskId, cause: { in: [PUBLISH_OUTAGE_WAIT_CAUSE, PUBLISH_OUTAGE_CLOSED_CAUSE] } },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { id: true, cause: true, createdAt: true, metadata: true },
  })) as Row | null;
  if (row?.cause !== PUBLISH_OUTAGE_WAIT_CAUSE) return null;
  return { id: row.id, taskId, createdAt: row.createdAt, metadata: parseMeta(row.metadata) };
}

/**
 * Whether the task's publication is still outstanding after an outage (merge/completion refused).
 *
 * @param db - Prisma client / Prismaクライアント
 * @param taskId - Task id / タスクID
 * @returns True while open / 保留中なら true
 * @throws When the transition log cannot be read (callers refuse) / 読めない場合
 */
export async function isPublishWaitOpen(db: unknown, taskId: number): Promise<boolean> {
  return (await readOpenPublishWait(db, taskId)) !== null;
}

/**
 * The open wait of a task that is still parked: `in-progress`, not halted, in the recorded
 * workflow status, and nothing happened since (a `verify` wait allows its own merge hold).
 *
 * @param db - Prisma client / Prismaクライアント
 * @param taskId - Task id / タスクID
 * @returns The wait, or null when not parked / 待ちの形でなければ null
 * @throws When a read fails (callers suppress the start) / 読めない場合
 */
export async function readParkedPublishWait(
  db: unknown,
  taskId: number,
): Promise<OpenPublishWait | null> {
  const wait = await readOpenPublishWait(db, taskId);
  if (!wait) return null;
  const model = (db as PublishWaitDb).task;
  const findTask = model?.findUnique as unknown as Query;
  const task = (await findTask.call(model, {
    where: { id: taskId },
    select: { status: true, workflowStatus: true, haltReason: true },
  })) as { status: string; workflowStatus: string | null; haltReason?: string | null } | null;
  if (task?.status !== 'in-progress' || task.haltReason) return null;
  const verify = wait.metadata.stage === 'verify';
  const expected = verify ? 'verify_done' : wait.metadata.workflowStatus;
  if (task.workflowStatus !== expected) return null;
  const ignored = verify
    ? [...RECORD_ONLY_TRANSITION_CAUSES, AWAITING_REQUIRED_MERGE_CAUSE]
    : RECORD_ONLY_TRANSITION_CAUSES;
  // The id breaks a same-timestamp tie: a manual change in the wait's millisecond is still newer.
  const newer = (await finder(db)!({
    where: {
      taskId,
      OR: [
        { createdAt: { gt: wait.createdAt } },
        { createdAt: wait.createdAt, id: { gt: wait.id } },
      ],
      NOT: { cause: { in: ignored } },
    },
    orderBy: { createdAt: 'desc' },
    select: { id: true, cause: true },
  })) as { cause?: string } | null;
  return newer ? null : wait;
}

/**
 * {@link readParkedPublishWait} as a predicate that suppresses on an unreadable state.
 *
 * @param db - Prisma client / Prismaクライアント
 * @param taskId - Task id / タスクID
 * @returns True when the task must not be selected or started / 起動してはいけなければ true
 */
export async function isPublishWaitParked(db: unknown, taskId: number): Promise<boolean> {
  try {
    return (await readParkedPublishWait(db, taskId)) !== null;
  } catch (err) {
    log.warn({ err, taskId }, '[publish-wait] Parked state unreadable — treating as parked');
    return true;
  }
}

async function writeRow(
  db: unknown,
  taskId: number,
  cause: string,
  status: string | null,
  metadata: object,
): Promise<void> {
  const model = (db as PublishWaitDb).workflowTransition;
  const create = model?.create as unknown as Query | undefined;
  if (typeof create !== 'function') throw new Error('workflowTransition is not writable');
  // NOTE: Not recordTransition — that one swallows failures, and a wait that was not written
  // would let the watcher merge the old head.
  await create.call(model, {
    data: {
      taskId,
      fromStatus: status,
      toStatus: status ?? 'in_progress',
      actor: 'system',
      cause,
      phase: 'verify',
      metadata: JSON.stringify(metadata),
    },
  });
}

/**
 * Record that a task waits for GitHub before it can publish.
 *
 * @param db - Prisma client / Prismaクライアント
 * @param taskId - Task id / タスクID
 * @param meta - Stage, status and context / 段階と文脈
 * @throws When the row cannot be written / 書けない場合
 */
export async function recordPublishWait(
  db: unknown,
  taskId: number,
  meta: PublishWaitMeta,
): Promise<void> {
  await writeRow(db, taskId, PUBLISH_OUTAGE_WAIT_CAUSE, meta.workflowStatus, meta);
  setPublishWaitDisplay(taskId, meta.stage);
}

/**
 * Close the task's open wait, if any. Never throws: an unclosed wait only keeps the merge held
 * until a later publication closes it.
 *
 * @param db - Prisma client / Prismaクライアント
 * @param taskId - Task id / タスクID
 * @param reason - Why it is over (`published`, `no_diff`, `not_outage`) / 閉じる理由
 */
export async function closePublishWait(db: unknown, taskId: number, reason: string): Promise<void> {
  try {
    const wait = await readOpenPublishWait(db, taskId);
    if (!wait) return;
    await writeRow(db, taskId, PUBLISH_OUTAGE_CLOSED_CAUSE, wait.metadata.workflowStatus, {
      reason,
      waitId: wait.id,
    });
    clearPublishWaitDisplay(taskId);
  } catch (err) {
    log.warn({ err, taskId, reason }, '[publish-wait] Could not close the wait');
  }
}
