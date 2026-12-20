/**
 * no-change-shortcut/state
 *
 * The marker of the "no change needed" shortcut (task 2023): two
 * WorkflowTransition causes, reading whether the marker is still in force, and
 * the one transaction that starts it. Takes its client as an argument and keeps
 * its imports light. Not responsible for withdrawing (withdraw.ts).
 */
import { createHash } from 'node:crypto';
import type { PrismaClient, Prisma } from '../../../generated/prisma-postgres';
import { buildServerPlan } from './server-plan';

export const NO_CHANGE_SHORTCUT_STARTED_CAUSE = 'no_change_shortcut_started';
export const NO_CHANGE_SHORTCUT_WITHDRAWN_CAUSE = 'no_change_shortcut_withdrawn';

/** Researcher's completion row: a new research run supersedes an older marker. */
const RESEARCH_COMPLETED_CAUSE = 'phase_completed:researcher';

type ReadTx = Pick<Prisma.TransactionClient, 'workflowTransition'>;

/** The marker in force for a task. */
export interface ShortcutState {
  startedId: number;
  startedAt: Date;
  researchSha256: string;
  serverPlanSha256: string;
}

/** @returns sha256 hex of a text / テキストのsha256 */
export function sha256Of(content: string): string {
  return createHash('sha256').update(content).digest('hex');
}

/** @returns A metadata column as an object, {} when unreadable / メタデータ */
export function readMetadata(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/**
 * The newest start row, unless a later withdrawal, completion or research run
 * ended it.
 *
 * @param db - Client or transaction / クライアント
 * @param taskId - Task / タスクID
 * @returns The marker, or null / 有効な印、無ければ null
 * @throws Propagates read failures: an unknown marker must not dispatch a phase. / 読み取り失敗は伝播
 */
export async function readShortcutState(db: ReadTx, taskId: number): Promise<ShortcutState | null> {
  // A client without the transition log cannot hold a marker (partial test clients); a real
  // read failure still throws.
  if (!db.workflowTransition?.findFirst) return null;
  const started = await db.workflowTransition.findFirst({
    where: { taskId, cause: NO_CHANGE_SHORTCUT_STARTED_CAUSE },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { id: true, cause: true, createdAt: true, metadata: true },
  });
  if (!started || started.cause !== NO_CHANGE_SHORTCUT_STARTED_CAUSE) return null;
  const ended = await db.workflowTransition.findFirst({
    where: {
      taskId,
      id: { gt: started.id },
      OR: [
        { cause: { in: [NO_CHANGE_SHORTCUT_WITHDRAWN_CAUSE, RESEARCH_COMPLETED_CAUSE] } },
        { toStatus: 'completed' },
      ],
    },
    select: { id: true },
  });
  if (ended) return null;
  const metadata = readMetadata(started.metadata);
  return {
    startedId: started.id,
    startedAt: started.createdAt,
    researchSha256: String(metadata.researchSha256 ?? ''),
    serverPlanSha256: String(metadata.serverPlanSha256 ?? ''),
  };
}

/**
 * Whether this research content already started a shortcut: the same conclusion
 * never gets a second one.
 *
 * @param db - Client or transaction / クライアント
 * @param taskId - Task / タスクID
 * @param researchSha256 - Research content hash / 調査内容のハッシュ
 * @returns True when a marker row names it / 使用済みなら true
 */
export async function hasUsedResearch(
  db: ReadTx,
  taskId: number,
  researchSha256: string,
): Promise<boolean> {
  const rows = await db.workflowTransition.findMany({
    where: {
      taskId,
      cause: { in: [NO_CHANGE_SHORTCUT_STARTED_CAUSE, NO_CHANGE_SHORTCUT_WITHDRAWN_CAUSE] },
    },
    select: { metadata: true },
  });
  return rows.some((row) => readMetadata(row.metadata).researchSha256 === researchSha256);
}

/**
 * Start the shortcut: status CAS, zero-change plan.md and the marker row, all or
 * nothing.
 *
 * @param db - Client / クライアント
 * @param p.expectedUpdatedAt - Task revision the decision was made on / 判定時の版
 * @returns False when the task moved on and nothing was written / 変化していれば false
 */
export async function startShortcut(
  db: PrismaClient,
  p: { taskId: number; researchSha256: string; expectedUpdatedAt: Date; verifierRole: string },
): Promise<boolean> {
  const { taskId, researchSha256, verifierRole } = p;
  const content = buildServerPlan();
  const serverPlanSha256 = sha256Of(content);
  return db.$transaction(async (tx) => {
    const moved = await tx.task.updateMany({
      where: { id: taskId, workflowStatus: 'research_done', updatedAt: p.expectedUpdatedAt },
      data: {
        workflowStatus: 'in_progress',
        updatedAt: new Date(Math.max(Date.now(), p.expectedUpdatedAt.getTime() + 1)),
      },
    });
    if (moved.count !== 1) return false;
    const existing = await tx.workflowFile.findUnique({
      where: { taskId_fileType: { taskId, fileType: 'plan' } },
    });
    if (existing) {
      const { sha256, sizeBytes } = existing;
      await tx.workflowFileVersion.create({
        data: { taskId, fileType: 'plan', content: existing.content, sha256, sizeBytes },
      });
    }
    const file = { content, sha256: serverPlanSha256, sizeBytes: Buffer.byteLength(content) };
    await tx.workflowFile.upsert({
      where: { taskId_fileType: { taskId, fileType: 'plan' } },
      create: { taskId, fileType: 'plan', ...file },
      update: file,
    });
    await tx.workflowTransition.create({
      data: {
        taskId,
        fromStatus: 'research_done',
        toStatus: 'in_progress',
        actor: 'system',
        cause: NO_CHANGE_SHORTCUT_STARTED_CAUSE,
        phase: 'research',
        metadata: JSON.stringify({ researchSha256, serverPlanSha256, verifierRole }),
      },
    });
    return true;
  });
}
