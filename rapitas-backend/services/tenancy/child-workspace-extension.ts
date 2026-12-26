/**
 * ChildWorkspaceExtension
 *
 * Gives a row created with no workspace in context its parent's workspace.
 * Only creates are touched; reads and their scoping belong to
 * workspace-extension, which stamps signed-in requests itself.
 */
import { createLogger } from '../../config/logger';
import { currentWorkspaceId } from './workspace-context';
import { inheritWorkspace } from './parent-workspace';

const log = createLogger('tenancy:child-workspace');

type Row = Record<string, unknown>;
type Owner = { workspaceId?: number };
type FindFirst = (args: {
  where: { id: number };
  select: object;
}) => Promise<{ workspaceId?: number | null; task?: unknown; config?: unknown } | null>;

/** The reads needed to resolve an owner, from the unextended client. */
export interface OwnerReader {
  task?: { findFirst: unknown };
  theme?: { findFirst: unknown };
  developerModeConfig?: { findFirst: unknown };
  agentSession?: { findFirst: unknown };
}

/**
 * The unextended client. `_createItxClient` is Prisma's own way to bind its
 * delegates to a running interactive transaction.
 */
export interface OwnerBase extends OwnerReader {
  _createItxClient?: (transaction: ItxTransaction) => OwnerReader;
}

interface ItxTransaction {
  kind: string;
  id?: string;
}

/** One parent to consult: which delegate, which row, and how to read its owner. */
interface ParentRef {
  delegate: keyof OwnerReader;
  id: unknown;
}

const WORKSPACE_ONLY = { workspaceId: true };
const VIA_TASK = { task: { select: WORKSPACE_ONLY } };
const SELECTS: Record<keyof OwnerReader, object> = {
  task: WORKSPACE_ONLY,
  theme: WORKSPACE_ONLY,
  // NOTE: DeveloperModeConfig.workspaceId stays NULL when made sessionless, so its task is read.
  developerModeConfig: VIA_TASK,
  agentSession: { ...WORKSPACE_ONLY, config: { select: VIA_TASK } },
};

/** Parents of a row, in priority order, per model. */
const PARENTS: Record<string, (row: Row) => ParentRef[]> = {
  Task: (row) => [
    { delegate: 'task', id: row.parentId },
    { delegate: 'theme', id: row.themeId },
  ],
  WorkflowTransition: (row) => [{ delegate: 'task', id: row.taskId }],
  WorkflowFile: (row) => [{ delegate: 'task', id: row.taskId }],
  WorkflowFileVersion: (row) => [{ delegate: 'task', id: row.taskId }],
  // NOTE: A config left NULL was hidden from every signed-in read, so the execution panel
  // got "No execution history" and showed the run settings instead of the live log.
  DeveloperModeConfig: (row) => [{ delegate: 'task', id: row.taskId }],
  AgentSession: (row) => [{ delegate: 'developerModeConfig', id: row.configId }],
  AgentExecution: (row) => [{ delegate: 'agentSession', id: row.sessionId }],
};

/** Read one parent's owner; `null` means the read failed, which is not "has no workspace". */
async function readOwner(client: OwnerReader, { delegate, id }: ParentRef): Promise<Owner | null> {
  if (typeof id !== 'number') return {};
  try {
    const reader = client[delegate] as { findFirst: FindFirst };
    const row = await reader.findFirst({ where: { id }, select: SELECTS[delegate] });
    type Holder = { workspaceId?: number | null; task?: { workspaceId?: number | null } };
    const config = (delegate === 'developerModeConfig' ? row : row?.config) as Holder | undefined;
    const own = inheritWorkspace(row);
    return own.workspaceId === undefined ? inheritWorkspace(config?.task) : own;
  } catch (err) {
    log.warn({ err, delegate, id }, '[tenancy] parent workspace lookup failed — left unowned');
    return null;
  }
}

/**
 * The `data` fragment an execution row takes from its session, for callers on
 * a client without extensions (the agent worker).
 *
 * @param client - Any client that can read agent sessions / セッションを読めるクライアント
 * @param sessionId - The execution's session / 実行が属するセッション
 * @returns `{ workspaceId }` when the session or its task has one, otherwise `{}` / 持ち主の断片
 */
export async function readSessionWorkspace(
  client: OwnerReader,
  sessionId: unknown,
): Promise<Owner> {
  return (await readOwner(client, { delegate: 'agentSession', id: sessionId })) ?? {};
}

/** Add the owner to one create payload, leaving an explicit workspaceId (null too) alone. */
async function stamp(
  base: OwnerReader,
  parentsOf: (row: Row) => ParentRef[],
  row: unknown,
  cache: Map<string, Promise<Owner | null>>,
): Promise<unknown> {
  if (typeof row !== 'object' || row === null) return row;
  const data = row as Row;
  if (data.workspaceId !== undefined) return row;
  for (const parent of parentsOf(data)) {
    if (typeof parent.id !== 'number') continue;
    const key = `${parent.delegate}:${parent.id}`;
    const owner = cache.get(key) ?? readOwner(base, parent);
    cache.set(key, owner);
    const found = await owner;
    // A lower-priority parent must not stand in for one that could not be read.
    if (found === null) return row;
    if (found.workspaceId !== undefined) return { ...data, ...found };
  }
  return row;
}

/**
 * Build the extension.
 *
 * NOTE: As with workspace-extension, nested writes inside `data` are not hooked.
 *
 * @param base - The unextended client used to read parents / 親を読む未拡張クライアント
 * @returns A Prisma client extension / Prisma クライアント拡張
 */
export function createChildWorkspaceExtension(base: OwnerBase) {
  return {
    name: 'child-workspace',
    query: {
      $allModels: {
        async $allOperations(call: {
          model?: string;
          operation: string;
          args: unknown;
          query: (args: unknown) => Promise<unknown>;
          __internalParams?: { transaction?: ItxTransaction };
        }) {
          const { model, operation, args, query } = call;
          const parentsOf = model === undefined ? undefined : PARENTS[model];
          // Signed-in requests are stamped by workspace-extension.
          if (!parentsOf || currentWorkspaceId() !== null) return query(args);
          const input = args as { data?: unknown; create?: unknown };
          // HACK(agent): a query hook is not handed the caller's transaction, so a parent
          // written there would be invisible to `base`. `__internalParams` is Prisma
          // internal; workflow-workspace-inherit.test.ts fails if an upgrade changes it.
          const tx = call.__internalParams?.transaction;
          const reader =
            tx?.kind === 'itx' && base._createItxClient ? base._createItxClient(tx) : base;
          const cache = new Map<string, Promise<Owner | null>>();
          const fill = (row: unknown) => stamp(reader, parentsOf, row, cache);

          if (operation === 'upsert') {
            return query({ ...input, create: await fill(input.create) });
          }
          if (!['create', 'createMany', 'createManyAndReturn'].includes(operation)) {
            return query(args);
          }
          const data = Array.isArray(input.data)
            ? await Promise.all(input.data.map(fill))
            : await fill(input.data);
          return query({ ...input, data });
        },
      },
    },
  };
}
