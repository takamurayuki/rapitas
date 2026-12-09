/**
 * override-publish-claim
 *
 * Marks that the publication after a review-hold override owns a task's
 * commit / PR, so the verifier run's CLI epilogue yields to it instead of
 * publishing from the same worktree. Not responsible for publishing or waiting.
 *
 * NOTE: In-process memory — the resolve route, the publication and the epilogue
 * run in the same process, and a restart drops all three together.
 * NOTE: No imports on purpose; tests that partially mock neighbouring modules
 * load this one for real.
 */

interface Claim {
  claimedAt: number;
  settled: Promise<void>;
  isSettled: boolean;
  awaitingVerifierRun: boolean;
  holders: number;
  resolve: () => void;
  /** The finished claim this one replaced, restored when this one is withdrawn. */
  previous: Claim | undefined;
  settle: () => void;
}

const claims = new Map<number, Claim>();

/** One caller's hold on a task's claim. */
export interface OverridePublishClaimHandle {
  /** Cleared once the publication has judged the verifier itself. */
  setAwaitingVerifierRun: (awaiting: boolean) => void;
  /** The publication ended; the mark stays so a late epilogue still yields. */
  settle: () => void;
  /** Withdraw before publication started. A mark another caller holds stays. */
  cancel: () => void;
}

/** What a reader may know about a task's claim. */
export interface OverridePublishClaim {
  claimedAt: number;
  /** Resolves when the publication ended. */
  settled: Promise<void>;
}

function createClaim(previous: Claim | undefined): Claim {
  let resolve: () => void = () => {};
  const settled = new Promise<void>((r) => (resolve = r));
  const claim: Claim = {
    claimedAt: Date.now(),
    settled,
    isSettled: false,
    // Set from creation, not from the start of the wait: the claim precedes the
    // hold's release, so no completion path can see the hold gone without it.
    awaitingVerifierRun: true,
    holders: 0,
    resolve,
    previous,
    settle: () => {
      claim.isSettled = true;
      claim.awaitingVerifierRun = false;
      claim.previous = undefined;
      claim.resolve();
    },
  };
  return claim;
}

/**
 * Claim the publication of an overridden task, reusing an unfinished claim.
 * Synchronous, so no other work runs between the check and the mark.
 *
 * @param taskId - Overridden task / 上書きされたタスク
 * @returns This caller's handle / この呼び出し用の操作
 */
export function claimOverridePublish(taskId: number): OverridePublishClaimHandle {
  const current = claims.get(taskId);
  const claim = current && !current.isSettled ? current : createClaim(current);
  claims.set(taskId, claim);
  claim.holders += 1;
  let cancelled = false;
  return {
    setAwaitingVerifierRun: (awaiting) => {
      claim.awaitingVerifierRun = awaiting;
    },
    settle: claim.settle,
    cancel: () => {
      if (cancelled || claim.isSettled) return;
      cancelled = true;
      claim.holders -= 1;
      if (claim.holders > 0 || claims.get(taskId) !== claim) return;
      // Anyone already waiting on this mark must not wait for a publication that never starts.
      claim.resolve();
      if (claim.previous) claims.set(taskId, claim.previous);
      else claims.delete(taskId);
    },
  };
}

/**
 * The task's claim, finished or not.
 *
 * @param taskId - Task id / タスクID
 * @returns The claim, or null when no override published this task / 無ければ null
 */
export function readOverridePublishClaim(taskId: number): OverridePublishClaim | null {
  const claim = claims.get(taskId);
  return claim ? { claimedAt: claim.claimedAt, settled: claim.settled } : null;
}

/**
 * Whether an override publication still has to judge the verifier, including
 * its wait for the verifier run to end.
 *
 * @param taskId - Task id / タスクID
 * @returns True until it has judged / 判定が終わるまで true
 */
export function isOverrideAwaitingVerifierRun(taskId: number): boolean {
  return claims.get(taskId)?.awaitingVerifierRun === true;
}

/** Drop every claim (tests only). */
export function resetOverridePublishClaims(): void {
  claims.clear();
}
