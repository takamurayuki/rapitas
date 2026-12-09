/**
 * auto-merge-inherited-hold
 *
 * Parks a PR whose failing checks are all red on the base branch too, and — once
 * the base recovers — re-checks that head against the current base instead of
 * reading the old failure as the PR's own (task 1863: 1859 spent a ci_repair on
 * a failure left over from a red develop). Not responsible for the other
 * CI-failure paths (auto-merge-ci-failure).
 */
import { prisma } from '../../config/database';
import { createLogger } from '../../config/logger';
import { recordTransition } from './transition-recorder';
import { notify } from './auto-merge-notify';
import { readMergeState, readHeadSha, updatePrBranch } from './auto-merge-checks';
import type { Candidate } from './auto-merge-candidates';
import { readBaseFailingJobs } from './auto-merge-ci-attribution';
import { readHoldStatus } from './auto-merge-steps/hold-status';
import {
  UPDATE_SPENDING_CAUSES,
  RECOVERY_PENDING_MS,
} from './ci-repair-round/no-diff-recovery/records';

const log = createLogger('workflow:auto-merge-inherited-hold');

/** WorkflowTransition.cause recording one update-branch attempt per head SHA. */
export const UPDATE_BRANCH_ATTEMPTED_CAUSE = 'auto_merge_update_branch_attempted';
/** Transition cause recorded when every failing check is inherited from the base branch. */
export const CI_INHERITED_HOLD_CAUSE = 'auto_merge_ci_inherited_hold';
/** The first update of a held head plus three retries. */
export const MAX_REFRESH_ATTEMPTS = 4;

interface HoldMeta {
  headSha?: unknown;
  inherited?: unknown;
  ok?: unknown;
  refreshExhausted?: unknown;
}

function parseMeta(raw: string | null): HoldMeta {
  try {
    const v: unknown = JSON.parse(raw ?? '{}');
    return v && typeof v === 'object' ? (v as HoldMeta) : {};
  } catch {
    return {};
  }
}

/** Hold rows that name the checks they held; other rows say nothing about what to wait for. */
async function readHoldRows(taskId: number): Promise<(HoldMeta & { inherited: string[] })[]> {
  const rows = await prisma.workflowTransition.findMany({
    where: { taskId, cause: CI_INHERITED_HOLD_CAUSE },
    select: { metadata: true },
  });
  return rows
    .map((r) => parseMeta(r.metadata))
    .filter((m): m is HoldMeta & { inherited: string[] } => Array.isArray(m.inherited));
}

async function writeRow(
  taskId: number,
  cause: string,
  metadata: Record<string, unknown>,
): Promise<void> {
  const status = await readHoldStatus(taskId);
  await recordTransition({
    taskId,
    fromStatus: status,
    toStatus: status,
    actor: 'system',
    cause,
    phase: 'verify',
    metadata,
  });
}

/**
 * Park a PR whose failing checks ALL fail on the base branch too. Nothing
 * inside the PR can turn them green, so a repair bounce would only burn an
 * implementer run and a budget slot (task 847, 2026-09-05). Recorded per head
 * SHA, again only when the head gains an inherited check; notified once.
 *
 * @param c - The auto-merge candidate / 対象候補
 * @param inherited - Failing checks that are red on the base / 本線でも赤の検査名
 */
export async function holdForInheritedFailures(c: Candidate, inherited: string[]): Promise<void> {
  // An unreadable head is not recorded: no later head would ever match it.
  const headSha = await readHeadSha(c.cwd, c.prNumber);
  if (!headSha) return;
  const rows = await readHoldRows(c.taskId).catch(() => []);
  const forHead = rows.filter((m) => m.headSha === headSha);
  const known = new Set(forHead.flatMap((m) => m.inherited));
  if (forHead.length > 0 && inherited.every((n) => known.has(n))) return;
  await writeRow(c.taskId, CI_INHERITED_HOLD_CAUSE, {
    headSha,
    prNumber: c.prNumber,
    baseBranch: c.baseBranch,
    inherited: [...new Set([...known, ...inherited])],
  });
  if (forHead.length > 0) return;
  await notify({
    taskId: c.taskId,
    type: 'auto_merge_ci_inherited',
    title: '自動マージ保留（本線由来のCI失敗）',
    message: `PR #${c.prNumber} の失敗チェック（${inherited.join(', ')}）は本線 ${c.baseBranch} でも失敗しており、このPRの変更では直せません。本線が緑になった後にブランチを更新して再評価します。`,
  });
  log.info(
    { taskId: c.taskId, prNumber: c.prNumber, inherited, headSha },
    '[auto-merge] CI failures inherited from base — holding instead of bouncing ci_repair',
  );
}

/**
 * Decide what a failure on an already-held head means. While the base is red the
 * PR waits; once it is green the base is pulled into the PR so the checks run on
 * the current combination — re-running the old jobs would test the same one.
 *
 * @param c - The auto-merge candidate / 対象候補
 * @param failedChecks - Failing blocking check names / 失敗チェック名
 * @param now - Current epoch ms (injected by tests) / 現在時刻
 * @returns True when the caller must stop here / 呼び出し元がここで終えるなら true
 */
export async function handleHeldInheritedFailure(
  c: Candidate,
  failedChecks: string[],
  now: number = Date.now(),
): Promise<boolean> {
  let rows: Awaited<ReturnType<typeof readHoldRows>>;
  try {
    // Existence first: a task never held (the common case) costs one row and no list read.
    const any = await prisma.workflowTransition.findFirst({
      where: { taskId: c.taskId, cause: CI_INHERITED_HOLD_CAUSE },
      select: { id: true },
    });
    if (!any) return false;
    rows = await readHoldRows(c.taskId);
  } catch (err) {
    log.warn({ err, taskId: c.taskId }, '[auto-merge] Hold records unreadable — waiting');
    return true;
  }
  if (rows.length === 0) return false;
  const headSha = await readHeadSha(c.cwd, c.prNumber);
  if (!headSha) return true;
  const forHead = rows.filter((m) => m.headSha === headSha);
  const held = new Set(forHead.flatMap((m) => m.inherited));
  if (failedChecks.length === 0 || !failedChecks.every((n) => held.has(n))) return false;
  // A conflicting branch cannot be updated; the conflict path owns it.
  if ((await readMergeState(c.cwd, c.prNumber)) === 'DIRTY') return false;
  const baseFailing = await readBaseFailingJobs(c.cwd, c.baseBranch);
  if ([...held].some((n) => baseFailing.has(n))) return true;
  // NOTE: Imported here — the module pulls in `ghPath`, which narrow mocks of the checks omit.
  const { readBehindBy } = await import('./ci-repair-round/no-diff-recovery/github');
  const behindBy = await readBehindBy(c.cwd, c.baseBranch, headSha);
  if (behindBy === null) return true;
  // The head already contains the base: the failure is not a leftover of it.
  if (behindBy === 0) return false;
  return refreshHeldBranch(c, headSha, forHead, [...held], now);
}

/** Update the held PR with its base, bounded per head. Always "handled". */
async function refreshHeldBranch(
  c: Candidate,
  headSha: string,
  forHead: HoldMeta[],
  held: string[],
  now: number,
): Promise<true> {
  let attempts: { metadata: string | null; createdAt: Date }[];
  try {
    const rows = await prisma.workflowTransition.findMany({
      where: { taskId: c.taskId, cause: { in: UPDATE_SPENDING_CAUSES } },
      select: { metadata: true, createdAt: true },
    });
    attempts = rows.filter((r) => parseMeta(r.metadata).headSha === headSha);
  } catch (err) {
    log.warn({ err, taskId: c.taskId }, '[auto-merge] Update attempts unreadable — waiting');
    return true;
  }
  const awaitingNewHead = attempts.some(
    (r) => parseMeta(r.metadata).ok !== false && now - r.createdAt.getTime() < RECOVERY_PENDING_MS,
  );
  if (awaitingNewHead) return true;

  if (attempts.length >= MAX_REFRESH_ATTEMPTS) {
    if (forHead.some((m) => m.refreshExhausted === true)) return true;
    await writeRow(c.taskId, CI_INHERITED_HOLD_CAUSE, {
      headSha,
      prNumber: c.prNumber,
      baseBranch: c.baseBranch,
      inherited: held,
      refreshExhausted: true,
    });
    await notify({
      taskId: c.taskId,
      type: 'auto_merge_ci_inherited_refresh_failed',
      title: '自動マージ保留（ブランチ更新に失敗）',
      message: `PR #${c.prNumber} は本線 ${c.baseBranch} の復旧後もブランチを更新できませんでした。手動で本線を取り込んでください。`,
    });
    return true;
  }

  const ok = await updatePrBranch(c.cwd, c.prNumber);
  await writeRow(c.taskId, UPDATE_BRANCH_ATTEMPTED_CAUSE, { headSha, ok, prNumber: c.prNumber });
  log.info(
    { taskId: c.taskId, prNumber: c.prNumber, headSha, ok },
    '[auto-merge] Base recovered — updated the held branch to run its checks again',
  );
  return true;
}
