/**
 * Conflict re-entry
 *
 * Decides whether a retried task must start by resolving a base-sync conflict
 * (its latest stop recorded one AND the branch still conflicts), and builds the
 * implementer-prompt section listing the files. Not responsible for moving the
 * workflow status (task-retry-handler) or for resolving the conflict.
 */
import { prisma } from '../../../config/database';
import { createLogger } from '../../../config/logger';
import { PR_RETRY_LIGHTWEIGHT_CAUSE } from '../blocked-task-policy';
import { conflictRecordFrom, type ConflictRecord } from './classify';
import { probeBranchConflicts, type BranchConflictProbe } from './conflict-reentry-probe';

const log = createLogger('workflow:conflict-reentry');

/** How far back the latest stop is searched. */
const STOP_SEARCH_ROWS = 100;

/**
 * The newest of these decides whether the section is shown: a `task_retried`
 * carrying `conflictReentry` shows it; a finished implementer run, a bounce or
 * the next stop ends it.
 */
const SECTION_CAUSES = [
  'task_retried',
  'phase_completed:implementer',
  'file_saved:plan',
  'file_saved:verify',
  'verify_repair',
  'blocked_auto_retry',
  'plan_revision_requested',
  'verify_pr_not_created',
  'verify_publication_failed',
  PR_RETRY_LIGHTWEIGHT_CAUSE,
];

/** What `task_retried` metadata keeps under `conflictReentry`. */
export interface ConflictReentry {
  baseBranch: string;
  /** Conflicted files measured at the retry, not at the stop. */
  files: string[];
}

/** A transition row as far as this module reads it. */
export interface ReentryRow {
  cause: string;
  metadata: string | null;
}

/** DB, disk and git reads of {@link detectConflictReentry}, injectable for tests. */
export interface ReentryDeps {
  /** Newest first. */
  listTransitions(taskId: number): Promise<ReentryRow[]>;
  latestWorktree(taskId: number): Promise<string | null>;
  usable(path: string): boolean | Promise<boolean>;
  probe(path: string, baseBranch: string): Promise<BranchConflictProbe>;
}

/** The production reads; tests replace only the git and disk ones. */
export const defaultReentryDeps: ReentryDeps = {
  listTransitions: (taskId) =>
    prisma.workflowTransition.findMany({
      where: { taskId },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: STOP_SEARCH_ROWS,
      select: { cause: true, metadata: true },
    }) as Promise<ReentryRow[]>,
  async latestWorktree(taskId) {
    const session = await prisma.agentSession.findFirst({
      where: { config: { taskId }, worktreePath: { not: null } },
      orderBy: { createdAt: 'desc' },
      select: { worktreePath: true },
    });
    // No fallback to the project directory: that would judge the wrong branch.
    return session?.worktreePath ?? null;
  },
  async usable(path) {
    // Imported here so loading this module pulls no git code in.
    const { canReuseWorktree } =
      await import('../../agents/orchestrator/git-operations/worktree/worktree-usable');
    return canReuseWorktree(path);
  },
  probe: (path, baseBranch) => probeBranchConflicts(path, baseBranch),
};

/**
 * The conflict record of the LATEST stop. An older conflict behind a newer,
 * different stop is ignored, and an unreadable row ends the search.
 */
function latestStopRecord(rows: ReentryRow[]): ConflictRecord | null {
  for (const row of rows) {
    // Throws on broken JSON; the caller treats that as "no re-entry".
    const meta = (JSON.parse(row.metadata || '{}') ?? {}) as Record<string, unknown>;
    // Notices such as blocked_escalated carry neither mark and are skipped.
    if (meta.taskStatusTo === 'blocked' || row.cause === PR_RETRY_LIGHTWEIGHT_CAUSE) {
      return conflictRecordFrom(meta.conflictRecord);
    }
  }
  return null;
}

async function detect(taskId: number, deps: ReentryDeps): Promise<ConflictReentry | null> {
  try {
    const record = latestStopRecord(await deps.listTransitions(taskId));
    if (!record) return null;
    const path = await deps.latestWorktree(taskId);
    if (!path || !(await deps.usable(path))) {
      log.warn({ taskId, path }, '[conflict-reentry] no usable worktree; resuming as before');
      return null;
    }
    const result = await deps.probe(path, record.baseBranch);
    if (result.status === 'unverifiable') {
      log.warn(
        { taskId, note: result.note },
        '[conflict-reentry] conflicts unverifiable; resuming as before',
      );
    }
    return result.status === 'conflicted'
      ? { baseBranch: record.baseBranch, files: result.files }
      : null;
  } catch (err) {
    log.warn({ err, taskId }, '[conflict-reentry] detection failed; resuming as before');
    return null;
  }
}

/** Detections in flight, so a double retry cannot get two different answers. */
const inFlight = new Map<number, Promise<ConflictReentry | null>>();

/**
 * Whether a retried task must start from resolving its base-sync conflict.
 *
 * @param taskId - Retried task / 再実行するタスク
 * @param deps - DB, disk and git reads / 読み取り
 * @returns The base branch and current conflicted files, or null to resume as before / 競合または null
 */
export function detectConflictReentry(
  taskId: number,
  deps: ReentryDeps = defaultReentryDeps,
): Promise<ConflictReentry | null> {
  const running = inFlight.get(taskId);
  if (running) return running;
  const started = detect(taskId, deps).finally(() => inFlight.delete(taskId));
  inFlight.set(taskId, started);
  return started;
}

/** The history read of {@link buildConflictReentrySection}, injectable for tests. */
export interface ReentrySectionDeps {
  /** The newest transition among {@link SECTION_CAUSES}. */
  findLatest(taskId: number): Promise<ReentryRow | null>;
}

const defaultSectionDeps: ReentrySectionDeps = {
  findLatest: (taskId) =>
    prisma.workflowTransition.findFirst({
      where: { taskId, cause: { in: SECTION_CAUSES } },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: { cause: true, metadata: true },
    }) as Promise<ReentryRow | null>,
};

function reentryFrom(value: unknown): ConflictReentry | null {
  const o = value as Partial<ConflictReentry> | null | undefined;
  if (typeof o?.baseBranch !== 'string' || !o.baseBranch) return null;
  if (!Array.isArray(o.files) || o.files.length === 0) return null;
  if (!o.files.every((f) => typeof f === 'string' && f)) return null;
  return { baseBranch: o.baseBranch, files: o.files };
}

/**
 * The implementer-prompt section for a task retried into a conflict.
 *
 * @param taskId - Task / タスクID
 * @param language - Output language / 出力言語
 * @param deps - History read / 履歴の読み取り
 * @returns The section, or '' when not applicable or unreadable / 節または空文字
 */
export async function buildConflictReentrySection(
  taskId: number,
  language: 'ja' | 'en',
  deps: ReentrySectionDeps = defaultSectionDeps,
): Promise<string> {
  try {
    const latest = await deps.findLatest(taskId);
    if (latest?.cause !== 'task_retried') return '';
    const reentry = reentryFrom(JSON.parse(latest.metadata || '{}')?.conflictReentry);
    if (!reentry) return '';
    const { baseBranch: base, files } = reentry;
    const list = files.map((f) => `- \`${f}\``);
    const steps = [`1. \`git fetch origin ${base}\``, `2. \`git merge origin/${base}\``];
    if (language === 'ja') {
      return [
        '## 最優先: 取り込みの競合の解消',
        `直前の停止は検証の不合格ではなく、\`origin/${base}\` の取り込みの競合です。差し戻し欄の verify.md が合格でも、競合は残っています。ほかの作業より先に解消してください。`,
        `### 再開時に確認した競合ファイル（全${files.length}件）`,
        ...list,
        '### 手順',
        ...steps,
        '3. 競合を解消する（両側の変更の意図を残す）',
        '4. `git add <解消したファイル>`',
        '5. `git commit`（取り込みコミットを作る）',
        '取り込みコミットを作ってから自己検証してください。未コミットの取り込みは後の処理で取り消されます。',
      ].join('\n');
    }
    return [
      '## First priority: resolve the base-merge conflict',
      `The last stop was not a verification failure: merging \`origin/${base}\` conflicts. The conflict remains even if the verify.md in the feedback section passed. Resolve it before anything else.`,
      `### Conflicted files checked at the retry (${files.length} in total)`,
      ...list,
      '### Steps',
      ...steps,
      '3. Resolve the conflicts (keep the intent of both sides)',
      '4. `git add <resolved files>`',
      '5. `git commit` (create the merge commit)',
      'Create the merge commit before self-verification. An uncommitted merge is aborted by later processing.',
    ].join('\n');
  } catch (err) {
    log.warn({ err, taskId }, '[conflict-reentry] section unavailable');
    return '';
  }
}
