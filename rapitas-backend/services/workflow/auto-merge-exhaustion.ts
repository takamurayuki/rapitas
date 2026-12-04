/**
 * auto-merge-exhaustion
 *
 * Terminal bookkeeping for auto-merge candidates whose bounded retry budgets
 * are exhausted (CI self-repairs, conflict-task re-files, or accumulated
 * blocks of any cause). Without a terminal mark, the watcher's 30-minute
 * block-retry window recycles a permanently-stuck PR forever: re-reading its
 * checks every tick, re-hitting the exhausted budget, and re-notifying the
 * user every notification-cooldown — observed spinning for 3+ days on tasks
 * 322/363. An exhausted mark parks the candidate; it resumes watching ONLY
 * when the PR's head commit changes (someone pushed a fix) or a person approves
 * the head in the app after the park's evidence was read (task 1742), or a
 * CI-caused park is followed by a closed CI-repair round (task 1747).
 */
import type { PrismaClient } from '../../generated/prisma-postgres';
import { prisma } from '../../config/database';
import { createLogger } from '../../config/logger';
import { recordTransition } from './transition-recorder';
import { readHeadSha } from './auto-merge-checks';
import { readHoldStatus } from './auto-merge-steps/hold-status';
import { countWithFailClosed } from '../../utils/database/fail-closed-count';
import { isGithubOutageHoldActive } from './github-outage/state';
import { isParkLifted, readApprovalResumedAt } from './auto-merge-approval-resume';

const log = createLogger('workflow:auto-merge-exhaustion');

/** WorkflowTransition.cause marking an exhausted (parked) auto-merge candidate. */
export const EXHAUSTED_CAUSE = 'auto_merge_exhausted';

/** Causes that mean the work LANDED — never watch again. */
const MERGED_CAUSES = ['auto_merged', 'pr_ci_completed'];

/**
 * Escape valve: a candidate that accumulates this many `auto_merge_blocked`
 * marks ALL-TIME is parked as exhausted even if no specific budget said so.
 * Catches repeating block reasons that have no own cap (e.g. 'ci timeout'
 * re-blocking every window on a PR whose CI never reports). At 3 blocks per
 * 30-minute window this triggers after ~2 hours of continuous spinning.
 */
const MAX_TOTAL_BLOCKS = Math.max(
  1,
  parseInt(process.env.RAPITAS_AUTOMERGE_MAX_TOTAL_BLOCKS ?? '12', 10) || 12,
);

// NOTE: Literal instead of ci-repair-round/settle's CI_REPAIR_SETTLED_CAUSE: a static import
// would load settle's git / DB modules into every consumer of this module (the watcher only
// imports settle dynamically). Keep in sync.
const CI_REPAIR_SETTLED_CAUSE = 'ci_repair_settled';

/** Park reasons written by auto-merge-ci-failure.ts — the only parks a settled round lifts (D5). */
const CI_PARK_REASON_PREFIXES = ['ci repair produced no diff', 'ci failed (repairs exhausted)'];

/** Re-read an exhausted PR's head SHA at most this often (gh API economy). */
const RECHECK_COOLDOWN_MS = 15 * 60_000;

/** taskId → last head-SHA recheck epoch ms. In-memory: a restart just rechecks once. */
const lastRecheckAt = new Map<number, number>();

/** Clear the recheck cooldown cache. Test-only. / テスト用リセット */
export function resetExhaustedRecheckCooldowns(): void {
  lastRecheckAt.clear();
}

/** Why a candidate was skipped (or admitted) by {@link decideTerminalState}. */
export interface TerminalDecision {
  /** True when the watcher must NOT process this candidate. */
  skip: boolean;
  /**
   * 'merged': terminally landed. 'exhausted': parked, head unchanged (or
   * unreadable). 'exhausted_now': the escape valve just parked it this tick —
   * the caller should notify the user once. 'resumed': head changed, admitted.
   */
  kind?: 'merged' | 'exhausted' | 'exhausted_now' | 'resumed';
  reason?: string;
}

/**
 * Park a candidate as exhausted, recording the PR's current head SHA so a
 * later push can be detected and watching resumed.
 *
 * @param taskId - Task whose retry budget ran out. / 上限到達したタスク
 * @param prNumber - The watched PR. / 対象PR
 * @param cwd - Repo directory for gh. / gh 実行ディレクトリ
 * @param reason - Which budget was exhausted. / 上限の種別
 * @param evidenceAt - When the deciding evidence was read; an approval after it
 *   lifts the park. / 判断の根拠を読んだ時刻
 */
export async function markExhausted(
  taskId: number,
  prNumber: number,
  cwd: string,
  reason: string,
  evidenceAt: Date = new Date(),
): Promise<void> {
  const headSha = await readHeadSha(cwd, prNumber);
  const status = await readHoldStatus(taskId);
  await recordTransition({
    taskId,
    fromStatus: status,
    toStatus: status,
    actor: 'system',
    cause: EXHAUSTED_CAUSE,
    phase: 'verify',
    metadata: { reason, prNumber, headSha, evidenceAt: evidenceAt.toISOString() },
  });
  log.info(
    { taskId, prNumber, reason, headSha },
    '[auto-merge] Candidate exhausted — parked until the PR head changes',
  );
}

/** Read the headSha recorded in an exhausted transition's metadata. */
function parseStoredHeadSha(metadata: string | null): string | null {
  if (!metadata) return null;
  try {
    const parsed = JSON.parse(metadata) as { headSha?: unknown };
    return typeof parsed.headSha === 'string' && parsed.headSha ? parsed.headSha : null;
  } catch {
    return null;
  }
}

/**
 * Whether a CI-caused park was lifted by a CI-repair round closed after it
 * (task 1747): the round proved the failure was outside the code. Conflict and
 * block-budget parks are never lifted here. Fails closed (keeps the park).
 */
async function liftedBySettle(
  db: Pick<PrismaClient, 'workflowTransition'>,
  taskId: number,
  park: { metadata: string | null; createdAt: Date },
): Promise<boolean> {
  let reason = '';
  try {
    const meta = JSON.parse(park.metadata ?? '{}') as { reason?: unknown } | null;
    reason = typeof meta?.reason === 'string' ? meta.reason : '';
  } catch {
    return false;
  }
  if (!CI_PARK_REASON_PREFIXES.some((prefix) => reason.startsWith(prefix))) return false;
  const settled = await db.workflowTransition
    .findFirst({
      where: { taskId, cause: CI_REPAIR_SETTLED_CAUSE },
      orderBy: { createdAt: 'desc' },
      select: { cause: true, createdAt: true },
    })
    .catch(() => null);
  return settled?.cause === CI_REPAIR_SETTLED_CAUSE && settled.createdAt > park.createdAt;
}

/** Whether a task is currently parked exhausted, and since when / at what head. */
export interface ExhaustionRecord {
  exhausted: boolean;
  headSha: string | null;
  exhaustedAt: Date | null;
}

const NOT_EXHAUSTED: ExhaustionRecord = { exhausted: false, headSha: null, exhaustedAt: null };

/**
 * Read-only, side-effect-free check of a task's latest merge/exhaustion
 * transition. Unlike {@link decideTerminalState} this performs NO gh calls, no
 * recheck cooldown bookkeeping, and never mutates state — it exists so callers
 * on a tight poll cadence (scope-overlap selection, the stale-PR reaper) can
 * ask "is this parked, and with which head SHA / since when" without
 * triggering decideTerminalState's 15-minute recheck side effects.
 *
 * @param prisma - Prisma client / Prismaクライアント
 * @param taskId - Candidate task / 候補タスク
 * @returns The latest exhaustion state, or all-false on any DB error (fail-open) / 枯渇状態
 */
export async function readExhaustionRecord(
  prisma: PrismaClient,
  taskId: number,
): Promise<ExhaustionRecord> {
  const latest = await prisma.workflowTransition
    .findFirst({
      where: { taskId, cause: { in: [...MERGED_CAUSES, EXHAUSTED_CAUSE] } },
      orderBy: { createdAt: 'desc' },
      select: { cause: true, metadata: true, createdAt: true },
    })
    .catch(() => null);
  if (!latest || latest.cause !== EXHAUSTED_CAUSE) return NOT_EXHAUSTED;
  if (isParkLifted(await readApprovalResumedAt(prisma, taskId), latest)) return NOT_EXHAUSTED;
  if (await liftedBySettle(prisma, taskId, latest)) return NOT_EXHAUSTED;
  return {
    exhausted: true,
    headSha: parseStoredHeadSha(latest.metadata),
    exhaustedAt: latest.createdAt,
  };
}

/**
 * Decide whether a candidate is terminally resolved, parked, or admissible.
 * A parked (exhausted) candidate is re-admitted when the PR's head commit
 * differs from the one recorded at park time — i.e. someone pushed new work —
 * or when an in-app approval lifted the park.
 *
 * @param taskId - Candidate task. / 候補タスク
 * @param prNumber - Its watched PR. / 対象PR
 * @param cwd - Repo directory for gh. / gh 実行ディレクトリ
 * @returns Skip/admit decision with the reason kind. / スキップ判定
 */
export async function decideTerminalState(
  taskId: number,
  prNumber: number,
  cwd: string,
): Promise<TerminalDecision> {
  const latest = await prisma.workflowTransition
    .findFirst({
      where: { taskId, cause: { in: [...MERGED_CAUSES, EXHAUSTED_CAUSE] } },
      orderBy: { createdAt: 'desc' },
      select: { cause: true, metadata: true, createdAt: true },
    })
    .catch(() => null);

  if (latest && MERGED_CAUSES.includes(latest.cause)) return { skip: true, kind: 'merged' };

  const resumedAt = await readApprovalResumedAt(prisma, taskId);
  if (
    latest &&
    !isParkLifted(resumedAt, latest) &&
    !(await liftedBySettle(prisma, taskId, latest))
  ) {
    // Parked as exhausted. Recheck the head SHA on a cooldown; between
    // rechecks the candidate stays parked (no gh calls, no notifications).
    const last = lastRecheckAt.get(taskId) ?? 0;
    if (Date.now() - last < RECHECK_COOLDOWN_MS) return { skip: true, kind: 'exhausted' };
    lastRecheckAt.set(taskId, Date.now());

    const current = await readHeadSha(cwd, prNumber);
    if (!current) return { skip: true, kind: 'exhausted' }; // can't verify — stay parked
    const stored = parseStoredHeadSha(latest.metadata);
    if (stored && stored === current) return { skip: true, kind: 'exhausted' };
    // Head moved (or the park never captured a SHA and one is readable now):
    // new commits mean a new situation — resume watching. If the budgets are
    // still exhausted the next park re-records the CURRENT sha, so this
    // re-admission cannot loop without an actual push in between.
    log.info(
      { taskId, prNumber, stored, current },
      '[auto-merge] Exhausted PR head changed — resuming watch',
    );
    return { skip: false, kind: 'resumed' };
  }

  // No standing terminal mark — escape valve on the blocks accumulated since the
  // last approval resume (all of them when there is none). FAIL
  // CLOSED on a count error (see countWithFailClosed): this is the exact
  // escape valve this module's header describes as having spun for 3+ days
  // on tasks 322/363 — a `.catch(() => 0)` here would let a DB hiccup reset
  // the apparent block-count to zero every tick, defeating the valve.
  const countedAt = new Date();
  const totalBlocks = await countWithFailClosed(
    prisma.workflowTransition.count({
      where: {
        taskId,
        cause: 'auto_merge_blocked',
        ...(resumedAt && { createdAt: { gt: resumedAt } }),
      },
    }),
    MAX_TOTAL_BLOCKS,
    log,
    { taskId, prNumber },
    'auto-merge-total-blocks',
  );
  if (totalBlocks >= MAX_TOTAL_BLOCKS) {
    // NOTE: task 1731 — no new give-up while GitHub is down; the watcher's gate holds the PR.
    if (isGithubOutageHoldActive(taskId)) return { skip: false };
    const reason = `block budget exhausted (${totalBlocks} blocks all-time)`;
    await markExhausted(taskId, prNumber, cwd, reason, countedAt);
    return { skip: true, kind: 'exhausted_now', reason };
  }

  return { skip: false };
}
