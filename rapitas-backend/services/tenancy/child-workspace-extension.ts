/**
 * ChildWorkspaceExtension
 *
 * Gives a row created with no workspace in context its parent's workspace, or
 * the default-marked one when no parent supplies it. Never creates a workspace.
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
  agentExecution?: { findFirst: unknown };
  experiment?: { findFirst: unknown };
  category?: { findFirst: unknown };
  workspace?: { findFirst: unknown };
}

type ParentDelegate = Exclude<keyof OwnerReader, 'workspace'>;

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
  delegate: ParentDelegate;
  id: unknown;
}

const WORKSPACE_ONLY = { workspaceId: true };
const VIA_TASK = { task: { select: WORKSPACE_ONLY } };
const SELECTS: Record<ParentDelegate, object> = {
  task: WORKSPACE_ONLY,
  theme: WORKSPACE_ONLY,
  // NOTE: DeveloperModeConfig.workspaceId stays NULL when made sessionless, so its task is read.
  developerModeConfig: VIA_TASK,
  agentSession: { ...WORKSPACE_ONLY, config: { select: VIA_TASK } },
  agentExecution: WORKSPACE_ONLY,
  experiment: WORKSPACE_ONLY,
  category: WORKSPACE_ONLY,
};

type ParentsOf = (row: Row) => ParentRef[];

const taskRef = (id: unknown): ParentRef => ({ delegate: 'task', id });
const themeRef = (id: unknown): ParentRef => ({ delegate: 'theme', id });
const viaTaskId: ParentsOf = (row) => [taskRef(row.taskId)];
const viaTaskThenTheme: ParentsOf = (row) => [taskRef(row.taskId), themeRef(row.themeId)];
const viaThemeId: ParentsOf = (row) => [themeRef(row.themeId)];
const noParent: ParentsOf = () => [];

/** Parents of a row, in priority order, per model. */
const PARENTS: Record<string, ParentsOf> = {
  Task: (row) => [taskRef(row.parentId), themeRef(row.themeId)],
  WorkflowTransition: viaTaskId,
  WorkflowFile: viaTaskId,
  WorkflowFileVersion: viaTaskId,
  // NOTE: A config left NULL was hidden from every signed-in read, so the execution panel
  // got "No execution history" and showed the run settings instead of the live log.
  DeveloperModeConfig: viaTaskId,
  AgentSession: (row) => [{ delegate: 'developerModeConfig', id: row.configId }],
  AgentExecution: (row) => [{ delegate: 'agentSession', id: row.sessionId }],
  // Rows written by background work, which a signed-in read hid while unowned.
  AgentExecutionLog: (row) => [{ delegate: 'agentExecution', id: row.executionId }],
  ActivityLog: viaTaskId,
  AssistantAction: viaTaskId,
  GatePrecisionCase: viaTaskId,
  JuryReviewRun: viaTaskId,
  Experiment: viaTaskId,
  TaskDependency: viaTaskId,
  CopilotMessage: viaTaskId,
  RequirementReviewRetryRequest: viaTaskId,
  KnowledgeEntry: viaTaskThenTheme,
  UserBehavior: viaTaskThenTheme,
  WorkflowLearningRecord: viaTaskThenTheme,
  WorkflowQueueItem: viaTaskThenTheme,
  DecisionLog: viaTaskThenTheme,
  AgentDecisionTrace: (row) => [
    taskRef(row.taskId),
    { delegate: 'agentExecution', id: row.executionId },
  ],
  TaskPattern: viaThemeId,
  UserBehaviorSummary: viaThemeId,
  EpisodeMemory: (row) => [{ delegate: 'experiment', id: row.experimentId }],
  GitHubPullRequest: (row) => [taskRef(row.linkedTaskId)],
  Note: (row) => [taskRef(row.sourceTaskId), themeRef(row.themeId)],
  Theme: (row) => [{ delegate: 'category', id: row.categoryId }],
  // No column to inherit through, so only the default mark can own these.
  TimelineEvent: noParent,
  Notification: noParent,
  MemoryTaskQueue: noParent,
  LearningPattern: noParent,
  ConsolidationRun: noParent,
  KnowledgeGraphNode: noParent,
  KnowledgeGraphEdge: noParent,
  Category: noParent,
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

/** The default-marked workspace; `{}` when none is marked, `null` when the read failed. */
async function readDefaultOwner(client: OwnerReader): Promise<Owner | null> {
  if (!client.workspace) return {};
  try {
    const reader = client.workspace as {
      findFirst: (args: object) => Promise<{ id: number } | null>;
    };
    const row = await reader.findFirst({
      where: { isDefault: true },
      orderBy: { id: 'asc' },
      select: { id: true },
    });
    return row ? { workspaceId: row.id } : {};
  } catch (err) {
    log.warn({ err }, '[tenancy] default workspace lookup failed — left unowned');
    return null;
  }
}

/** A readable parent without an owner falls back to the default; an unreadable one does not. */
async function readOwnerOrDefault(client: OwnerReader, ref: ParentRef): Promise<Owner | null> {
  const own = await readOwner(client, ref);
  return own && own.workspaceId === undefined ? readDefaultOwner(client) : own;
}

/**
 * The `data` fragment an execution row takes from its session, for callers on
 * a client without extensions (the agent worker).
 *
 * @param client - Any client that can read agent sessions / セッションを読めるクライアント
 * @param sessionId - The execution's session / 実行が属するセッション
 * @returns `{ workspaceId }` from the session, its task or the default mark, otherwise `{}`
 *   / 持ち主の断片
 */
export async function readSessionWorkspace(
  client: OwnerReader,
  sessionId: unknown,
): Promise<Owner> {
  return (await readOwnerOrDefault(client, { delegate: 'agentSession', id: sessionId })) ?? {};
}

/**
 * The owner of an execution, for log writers on a client without extensions.
 *
 * @param client - Any client that can read executions / 実行を読めるクライアント
 * @param executionId - The execution the rows belong to / 行が属する実行
 * @returns `{ workspaceId }` (its own or the default mark), `{}` when there is neither,
 *   `null` when a read failed / 持ち主の断片。無ければ `{}`、読めなければ `null`
 */
export async function readExecutionWorkspace(
  client: OwnerReader,
  executionId: number,
): Promise<Owner | null> {
  return readOwnerOrDefault(client, { delegate: 'agentExecution', id: executionId });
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
  const fallback = cache.get('default') ?? readDefaultOwner(base);
  cache.set('default', fallback);
  const owner = await fallback;
  return owner?.workspaceId === undefined ? row : { ...data, ...owner };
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
