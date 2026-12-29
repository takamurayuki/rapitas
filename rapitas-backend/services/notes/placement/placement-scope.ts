/**
 * PlacementScope
 *
 * Workspace rules for everything a note points at (design §2.2「ワークスペース」):
 * a related row — placement target, source task, linked task — is fetched
 * with an explicit workspace condition and compared for equality with the
 * request's workspace (NULL matches only NULL). A miss and a row in another
 * workspace are the same answer, so nothing leaks about other workspaces.
 *
 * NOTE: One exception, for themes only: a session-less request also reaches a
 * theme linked to a goal (`projectId`) in any workspace. Screen requests carry
 * no workspace while goal themes do, so a note asked for on a goal's screen
 * would otherwise never reach the goal's theme. A request with a session is
 * not widened.
 *
 * Also the background rule: a job reads a row without scope, takes the row's
 * own workspaceId as its membership, and does the rest inside that workspace.
 *
 * Not responsible for the note row itself — see note-scope.
 */
import { runInWorkspace } from '../../tenancy/workspace-context';
import { requestWorkspaceId } from '../note-scope';
import type { PrismaInstance, PrismaTx } from '../note-record';

/** A row that carries its workspace. */
export interface Owned {
  workspaceId: number | null;
}

/**
 * Equality of a row's workspace with an expected one. NULL equals only NULL.
 *
 * @param row - The fetched row, or null / 取得した行
 * @param workspaceId - The expected workspace / 期待するワークスペース
 * @returns true when the row exists and belongs there / 存在して所属が一致すれば true
 */
export function belongsTo(row: Owned | null | undefined, workspaceId: number | null): boolean {
  return !!row && (row.workspaceId ?? null) === workspaceId;
}

/**
 * The `where` fragment for the themes the request can reach (see the header's
 * exception). Every theme query of the placement path uses this one rule, so a
 * theme that can be saved to is also the one displayed.
 *
 * @param ws - The request's workspace / リクエストのワークスペース
 * @returns The condition / テーマの範囲条件
 */
export function themeScopeWhere(ws: number | null = requestWorkspaceId()) {
  return ws === null
    ? { OR: [{ workspaceId: null }, { projectId: { not: null } }] }
    : { workspaceId: ws };
}

/**
 * Whether a fetched theme is within reach of the request's workspace — the
 * row-side form of themeScopeWhere.
 *
 * @param row - The theme with `projectId`, or null / 取得したテーマ
 * @param ws - The request's workspace / リクエストのワークスペース
 * @returns true when it is in scope / 範囲内なら true
 */
export function isThemeInScope(
  row: (Owned & { projectId?: number | null }) | null | undefined,
  ws: number | null,
): boolean {
  return belongsTo(row, ws) || (ws === null && row?.projectId != null);
}

/**
 * Run `fn` as a member of `workspaceId`: inside runInWorkspace for a number,
 * as-is for the NULL partition (requestWorkspaceId() is then null, so every
 * explicit condition says `workspaceId: null`).
 *
 * @param workspaceId - The membership a job settled on / 確定した所属
 * @param fn - The work / 処理
 * @returns What fn resolves to / fn の結果
 */
export async function inWorkspaceOf<T>(
  workspaceId: number | null,
  fn: () => Promise<T>,
): Promise<T> {
  return workspaceId === null ? fn() : runInWorkspace(workspaceId, fn);
}

/** A task as the placement code reads it. */
export interface ScopedTask extends Owned {
  id: number;
  themeId: number | null;
  parentId: number | null;
  title?: string;
}

const TASK_SELECT = {
  id: true,
  workspaceId: true,
  themeId: true,
  parentId: true,
  title: true,
} as const;

/**
 * A task in the request's workspace, or null.
 *
 * @param db - Client or transaction / クライアント
 * @param taskId - The task / タスクID
 * @returns The task when it is in scope / 範囲内のタスク
 */
export async function findTaskInScope(db: PrismaTx, taskId: number): Promise<ScopedTask | null> {
  const ws = requestWorkspaceId();
  const row = (await db.task.findFirst({
    where: { id: taskId, workspaceId: ws },
    select: TASK_SELECT,
  })) as ScopedTask | null;
  return belongsTo(row, ws) ? row : null;
}

/**
 * Tasks in the request's workspace, by id; ids outside it are simply absent.
 *
 * @param db - Client or transaction / クライアント
 * @param taskIds - The tasks / タスクID
 * @returns id → task / ID とタスクの対応
 */
export async function findTasksInScope(
  db: PrismaInstance,
  taskIds: number[],
): Promise<Map<number, ScopedTask>> {
  const ws = requestWorkspaceId();
  const out = new Map<number, ScopedTask>();
  if (taskIds.length === 0) return out;
  const rows = (await db.task.findMany({
    where: { id: { in: [...new Set(taskIds)] }, workspaceId: ws },
    select: TASK_SELECT,
  })) as ScopedTask[];
  for (const row of rows) if (belongsTo(row, ws)) out.set(row.id, row);
  return out;
}

/** Which placement targets exist in a workspace. */
export type PlacementTargetModel = 'theme' | 'category' | 'noteFolder';

/**
 * Whether a placement target (theme, category, folder) is in the request's
 * workspace; a theme follows isThemeInScope.
 *
 * @param db - Client or transaction / クライアント
 * @param model - Which table / 対象の表
 * @param id - The target / 配置先ID
 * @returns true when it is in scope / 範囲内なら true
 */
export async function isTargetInScope(
  db: PrismaInstance,
  model: PlacementTargetModel,
  id: number,
): Promise<boolean> {
  const ws = requestWorkspaceId();
  const delegate = db[model] as unknown as {
    findFirst: (args: unknown) => Promise<Owned | null>;
  };
  // NOTE: only Theme has a `projectId` column; selecting it elsewhere fails in Prisma.
  const isTheme = model === 'theme';
  const row = await delegate.findFirst({
    where: { id, ...(isTheme ? themeScopeWhere(ws) : { workspaceId: ws }) },
    select: { id: true, workspaceId: true, ...(isTheme ? { projectId: true } : {}) },
  });
  return isTheme ? isThemeInScope(row, ws) : belongsTo(row, ws);
}
