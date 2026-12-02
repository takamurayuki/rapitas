/**
 * ci-repair-round / head-unchanged
 *
 * Decides whether a verified task that went through a CI-repair round without
 * changing its PR head may still rely on the merge hold recorded before that
 * round. Read-only: it never writes a transition (operator decision D3-A).
 * Not responsible for the merge itself or for CI state (the watcher checks CI).
 */
import { prisma } from '../../../config/database';
import type { RoundTransitionRow } from './round-state';
import type { LiveGitState, PublishTarget } from './publish-target';

/** Result of the head-unchanged evaluation; `reason` names the first failed condition. */
export type HeadUnchangedResult = { ok: true } | { ok: false; reason: string };

/** Reads the evaluation needs — injectable so tests can fake git and gh. */
export interface HeadUnchangedProbe {
  /** Transition rows of the task created at or after `since`. */
  readRows(taskId: number, since: Date): Promise<RoundTransitionRow[]>;
  /** Open PR, head branch and the latest session worktree; null when unresolved. */
  resolveTarget(taskId: number): Promise<PublishTarget | null>;
  /** PR head SHA as GitHub reports it; null on failure. */
  readPrHead(cwd: string, prNumber: number): Promise<string | null>;
  /** Branch checked out in the worktree; null when git cannot answer. */
  readBranch(cwd: string): Promise<string | null>;
  /** Local HEAD and uncommitted count of the worktree. */
  readGitState(cwd: string, branch: string): Promise<LiveGitState>;
}

// NOTE: Literal causes instead of round-state's constants: round-state imports
// '../../../config', which partial `mock.module('…/config/database')` in the
// guard's tests cannot satisfy. Keep in sync with round-state.ts.
const CI_REPAIR = 'ci_repair';

/**
 * Causes after the merge hold that change the code or the verification, so the
 * earlier verification no longer stands. `ci_repair_no_diff` is deliberately
 * absent: it records that the fix changed nothing. State-only rows (questions,
 * requeues, blocked, manual_status_change) are not listed; whether the code
 * changed is proven separately against git and gh (task 1660 plan).
 */
export const INVALIDATING_CAUSES: ReadonlyMap<string, string> = new Map([
  ['ci_repair_publish_failed', 'publish_failed'],
  ['ci_repair_fix_pushed', 'fix_pushed'],
  ['file_saved:verify', 'verify_saved'],
  ['verify_repair', 'verify_repair'],
  ['file_saved:plan', 'replanned'],
  ['file_saved:research', 'replanned'],
]);

/** The only causes the evaluation reads; state-only rows are never fetched. */
const RELEVANT_CAUSES = [CI_REPAIR, ...INVALIDATING_CAUSES.keys()];

function headShaOf(raw: string | null): string | null {
  if (!raw) return null;
  try {
    const v: unknown = JSON.parse(raw);
    const sha = v && typeof v === 'object' ? (v as { headSha?: unknown }).headSha : null;
    return typeof sha === 'string' && sha.length > 0 ? sha : null;
  } catch {
    return null;
  }
}

/**
 * Production probe. Dynamic imports keep this module free of a static
 * dependency on auto-merge-checks / publish-target, which tests mock partially.
 *
 * @returns Probe backed by Prisma, git and gh / 本番の読み取り
 */
async function defaultProbe(): Promise<HeadUnchangedProbe> {
  const [checks, target] = await Promise.all([
    import('../auto-merge-checks'),
    import('./publish-target'),
  ]);
  return {
    readRows: async (taskId, since) => {
      // NOTE: Filtered by cause and NOT capped: a `take` would drop the oldest
      // rows, and an invalidating row there must still withhold the merge.
      const rows = await prisma.workflowTransition.findMany({
        where: { taskId, createdAt: { gte: since }, cause: { in: RELEVANT_CAUSES } },
        orderBy: { createdAt: 'desc' },
        select: { cause: true, createdAt: true, metadata: true },
      });
      return rows.map((r) => ({
        cause: r.cause ?? '',
        createdAt: r.createdAt,
        metadata: r.metadata ?? null,
      }));
    },
    resolveTarget: (taskId) => target.resolvePublishTarget(taskId),
    readPrHead: (cwd, pr) => checks.readHeadSha(cwd, pr),
    readBranch: async (cwd) => {
      const out = await target
        .defaultGitRunner(['rev-parse', '--abbrev-ref', 'HEAD'], cwd)
        .catch(() => '');
      const name = out.trim();
      return name.length > 0 ? name : null;
    },
    readGitState: (cwd, branch) => target.readLiveGitState(cwd, branch),
  };
}

/**
 * Whether the merge hold recorded before the newest CI-repair round still
 * stands because the round changed nothing. Conditions are checked in plan
 * order; DB-only conditions come first so cheap refusals spawn no git / gh.
 *
 * @param taskId - Candidate task / 対象タスクID
 * @param workflowStatus - Current workflow status of the task / 現在のワークフロー状態
 * @param holdAt - createdAt of the newest merge hold / 最新のマージ待ち記録の時刻
 * @param probe - Injected reads (default: Prisma, git, gh) / 読み取りの依存
 * @returns ok, or the first failed condition / 通せるか、最初に外れた条件
 * @throws When the transition log cannot be read (the guard fails closed) / 記録が読めない場合
 */
export async function evaluateHeadUnchangedHold(
  taskId: number,
  workflowStatus: string | null,
  holdAt: Date,
  probe?: HeadUnchangedProbe,
): Promise<HeadUnchangedResult> {
  if (workflowStatus !== 'verify_done') return { ok: false, reason: 'not_verify_done' };
  const p = probe ?? (await defaultProbe());
  const before = await readRecord(p, taskId, holdAt);
  if (!before.ok) return before;
  const target = await p.resolveTarget(taskId);
  if (!target) return { ok: false, reason: 'target_unresolved' };
  const prHead = await p.readPrHead(target.cwd, target.prNumber);
  if (!prHead) return { ok: false, reason: 'pr_head_unreadable' };
  if (prHead !== before.failedHead) return { ok: false, reason: 'head_changed' };
  const branch = await p.readBranch(target.cwd);
  if (!branch) return { ok: false, reason: 'worktree_unreadable' };
  if (branch !== target.branch) return { ok: false, reason: 'worktree_off_branch' };
  const git = await p.readGitState(target.cwd, target.branch);
  if (git.localHead == null || git.dirtyCount == null) {
    return { ok: false, reason: 'worktree_unreadable' };
  }
  if (git.localHead !== prHead || git.dirtyCount !== 0) {
    return { ok: false, reason: 'unpublished_changes' };
  }
  // A publication or verify save can be recorded while git / gh were being read;
  // re-read so such a row withholds this call instead of the next one.
  const afterReads = await readRecord(p, taskId, holdAt);
  if (!afterReads.ok) return afterReads;
  if (afterReads.count !== before.count) return { ok: false, reason: 'records_changed' };
  return { ok: true };
}

type RecordRead = { ok: true; failedHead: string; count: number } | { ok: false; reason: string };

/**
 * DB-only part of the evaluation: no invalidating row since the hold, and every
 * `ci_repair` since then failed on the same recorded head.
 *
 * @param p - Probe / 読み取りの依存
 * @param taskId - Candidate task / 対象タスクID
 * @param holdAt - createdAt of the newest merge hold / 最新のマージ待ち記録の時刻
 * @returns The failed head and row count, or the failed condition / 失敗したヘッドと件数、または理由
 */
async function readRecord(
  p: HeadUnchangedProbe,
  taskId: number,
  holdAt: Date,
): Promise<RecordRead> {
  // NOTE: `>=` keeps a row recorded in the same millisecond as the hold; the hold
  // row itself is neither a repair nor invalidating, so it never decides anything.
  const rows = (await p.readRows(taskId, holdAt))
    .filter((r) => r.createdAt.getTime() >= holdAt.getTime())
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  for (const row of rows) {
    const reason = INVALIDATING_CAUSES.get(row.cause);
    if (reason) return { ok: false, reason };
  }
  const shas = rows.filter((r) => r.cause === CI_REPAIR).map((r) => headShaOf(r.metadata));
  const failedHead = shas[0];
  if (!failedHead || shas.some((sha) => sha !== failedHead)) {
    return { ok: false, reason: 'head_unknown' };
  }
  return { ok: true, failedHead, count: rows.length };
}
