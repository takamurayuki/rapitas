/**
 * milestone-confirm-notice
 *
 * Asks the person to confirm a milestone once every task linked to it is
 * finished, with one notification per milestone. Whether the request was
 * already sent is read from the stored Notification (type + metadata).
 * Not responsible for marking a milestone `reached`; only the person does that.
 */
import { createLogger } from '../../config/logger';
import type { PrismaInstance } from '../notes/note-record';

const log = createLogger('services:goals:milestone-confirm-notice');

/** Notification type of the confirmation request. */
export const MILESTONE_CONFIRM_TYPE = 'milestone_confirm_requested';

/** One milestone with the rows that decide whether it can be confirmed. */
export interface ConfirmMilestone {
  id: number;
  name: string;
  status: string;
  projectId: number;
  /** Every task linked to the milestone, subtasks included. */
  tasks: Array<{ status: string }>;
}

/** Reads needed by the check; injected so tests need no database. */
export interface ConfirmStore {
  findMilestoneIdForTask(taskId: number): Promise<number | null>;
  loadMilestone(milestoneId: number): Promise<ConfirmMilestone | null>;
  listOpenMilestoneIds(): Promise<number[]>;
  /** True when a request with exactly this stored metadata exists. */
  hasNotice(metadata: string): Promise<boolean>;
}

/** Notification writer; defaults to createNotification. */
export type ConfirmNotify = (params: {
  type: 'milestone_confirm_requested';
  title: string;
  message: string;
  link?: string;
  metadata?: Record<string, unknown>;
}) => Promise<unknown>;

/** Replaceable dependencies; each defaults to the real one. */
export interface ConfirmDeps {
  db?: PrismaInstance;
  store?: ConfirmStore;
  notify?: ConfirmNotify;
}

/**
 * Whether the person should be asked: open, at least one task done, and no
 * task left other than done or cancelled.
 *
 * @param milestone - Milestone with its tasks / 節目と紐づくタスク
 * @returns True when the request is due / 確認を頼むべきなら true
 */
export function isReadyForConfirmation(milestone: ConfirmMilestone): boolean {
  return (
    milestone.status === 'open' &&
    milestone.tasks.some((t) => t.status === 'done') &&
    milestone.tasks.every((t) => t.status === 'done' || t.status === 'cancelled')
  );
}

/**
 * The metadata of a request, also the duplicate key.
 *
 * NOTE: createNotification stores exactly this object; adding a key here or
 * passing `i18n` changes the stored string and every old request is sent again.
 */
function noticeMetadata(milestoneId: number): { milestoneId: number } {
  return { milestoneId };
}

async function createPrismaConfirmStore(db?: PrismaInstance): Promise<ConfirmStore> {
  const client =
    db ?? ((await import('../../config/database')).prisma as unknown as PrismaInstance);
  return {
    findMilestoneIdForTask: async (taskId) => {
      const task = await client.task.findFirst({
        where: { id: taskId },
        select: { milestoneId: true },
      });
      return task?.milestoneId ?? null;
    },
    loadMilestone: (milestoneId) =>
      client.milestone.findFirst({
        where: { id: milestoneId },
        select: {
          id: true,
          name: true,
          status: true,
          projectId: true,
          tasks: { select: { status: true } },
        },
      }),
    listOpenMilestoneIds: async () =>
      (await client.milestone.findMany({ where: { status: 'open' }, select: { id: true } })).map(
        (m) => m.id,
      ),
    hasNotice: async (metadata) =>
      (await client.notification.findFirst({
        where: { type: MILESTONE_CONFIRM_TYPE, metadata },
        select: { id: true },
      })) !== null,
  };
}

// NOTE: The duplicate check is a read followed by a write and the schema has no
// unique key for it, so calls for one milestone run one after another. This is
// enough because the backend is a single process.
const queues = new Map<number, Promise<void>>();

function serialized(milestoneId: number, run: () => Promise<void>): Promise<void> {
  const next = (queues.get(milestoneId) ?? Promise.resolve()).catch(() => {}).then(run);
  queues.set(milestoneId, next);
  return next.finally(() => {
    if (queues.get(milestoneId) === next) queues.delete(milestoneId);
  });
}

async function notifyIfReady(
  milestoneId: number,
  store: ConfirmStore,
  notify: ConfirmNotify | undefined,
): Promise<void> {
  await serialized(milestoneId, async () => {
    const milestone = await store.loadMilestone(milestoneId);
    if (!milestone || !isReadyForConfirmation(milestone)) return;
    const metadata = noticeMetadata(milestoneId);
    if (await store.hasNotice(JSON.stringify(metadata))) return;
    const send: ConfirmNotify =
      notify ??
      (async (params) =>
        (await import('../communication/notification-service')).createNotification(params));
    await send({
      type: MILESTONE_CONFIRM_TYPE,
      title: 'マイルストーンの達成を確認してください',
      message: `「${milestone.name}」のタスクがすべて終わりました。達成できたか確かめてください`,
      link: `/goals/detail?id=${milestone.projectId}`,
      metadata,
    });
  });
}

/**
 * Check the milestone of a task that was just completed. Never throws.
 *
 * @param taskId - The completed task / 完了したタスク
 * @param deps - Optional client, store and notifier / 差し替え可能な依存
 */
export async function notifyMilestoneConfirmForTask(
  taskId: number,
  deps: ConfirmDeps = {},
): Promise<void> {
  try {
    const store = deps.store ?? (await createPrismaConfirmStore(deps.db));
    const milestoneId = await store.findMilestoneIdForTask(taskId);
    if (milestoneId === null) return;
    await notifyIfReady(milestoneId, store, deps.notify);
  } catch (err) {
    log.warn({ err, taskId }, '[milestone-confirm-notice] Check after completion failed');
  }
}

/**
 * Check every open milestone, for completions that bypass the shared entry
 * point. Never throws: one failing milestone does not stop the others.
 *
 * @param deps - Optional client, store and notifier / 差し替え可能な依存
 */
export async function notifyReadyMilestones(deps: ConfirmDeps = {}): Promise<void> {
  let store: ConfirmStore;
  let ids: number[];
  try {
    store = deps.store ?? (await createPrismaConfirmStore(deps.db));
    ids = await store.listOpenMilestoneIds();
  } catch (err) {
    log.error({ err }, '[milestone-confirm-notice] Failed to read milestones');
    return;
  }
  for (const milestoneId of ids) {
    try {
      await notifyIfReady(milestoneId, store, deps.notify);
    } catch (err) {
      log.error({ err, milestoneId }, '[milestone-confirm-notice] Failed; continuing');
    }
  }
}
