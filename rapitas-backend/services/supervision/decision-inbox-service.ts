/**
 * Decision inbox service
 *
 * Production wiring of the inbox: the Prisma stores plus an uncached `gh`
 * lookup for PR state. `getDecisionList` only reads; `syncDecisionInbox` is
 * the one that excludes and releases, so a GET never writes. Decision points
 * (an answer, a lifted halt, a PR approval / merge / close) call
 * {@link requestDecisionInboxReconcile} so a release does not wait for the timer.
 */
import { createLogger } from '../../config/logger';
import { fetchPrDecisionState } from '../workflow/auto-run/open-pr-files-cache-decision';
import { collectDecisions, listDecisions } from './decision-inbox';
import { applyInboxExclusions, reconcileInboxExclusions } from './decision-inbox-exclusion';
import type { PrismaClient } from '../../generated/prisma-postgres';
import {
  createPrismaExclusionStore,
  createPrismaInboxStore,
  listInboxHeldTaskIdsFrom,
  prismaExclusionStore,
  prismaInboxStore,
} from './decision-inbox-prisma-store';
import type {
  DecisionList,
  ExclusionStore,
  InboxStore,
  PrStateFetcher,
} from './decision-inbox-types';

const logger = createLogger('decision-inbox-service');

/** Production PR lookup: GitHub, uncached, scoped by `--repo` when the integration is known. */
export const ghPrStateFetcher: PrStateFetcher = (pr) =>
  fetchPrDecisionState({ prNumber: pr.prNumber, repository: pr.repository, cwd: pr.cwd });

/** Injectable collaborators of the sync (tests swap them). */
export interface DecisionInboxDeps {
  inbox: InboxStore;
  exclusions: ExclusionStore;
  fetchState: PrStateFetcher;
}

const productionDeps: DecisionInboxDeps = {
  inbox: prismaInboxStore,
  exclusions: prismaExclusionStore,
  fetchState: ghPrStateFetcher,
};

/**
 * The current inbox, for display. Reads only.
 *
 * @param deps - Collaborators (tests) / 依存
 * @returns Items (capped per kind) and full per-kind counts / 項目と種類別件数
 */
export async function getDecisionList(
  deps: DecisionInboxDeps = productionDeps,
): Promise<DecisionList> {
  return listDecisions(deps.inbox, deps.fetchState);
}

/**
 * One pass bringing auto-run exclusions in line with the inbox: exclude what
 * entered it, put back what left it. Works on every pending decision, never
 * only the displayed ones.
 *
 * @param deps - Collaborators (tests) / 依存
 * @returns Task ids excluded and released by this pass / 今回の除外・復帰タスクID
 */
export async function runDecisionInboxSync(
  deps: DecisionInboxDeps = productionDeps,
): Promise<{ excluded: number[]; released: number[] }> {
  const collection = await collectDecisions(deps.inbox, deps.fetchState);
  const excluded = await applyInboxExclusions(collection.items, deps.exclusions);
  const released = await reconcileInboxExclusions(collection, deps.exclusions, deps.fetchState);
  return { excluded, released };
}

let inFlight: Promise<{ excluded: number[]; released: number[] }> | null = null;
let rerunRequested = false;

/**
 * Run a sync, never two at once in this process. A request arriving while a
 * pass runs is folded into one follow-up pass, so a decision made mid-pass
 * is still seen.
 *
 * @param deps - Collaborators (tests) / 依存
 * @returns The result of the pass that covered this request / 結果
 */
export function syncDecisionInbox(
  deps: DecisionInboxDeps = productionDeps,
): Promise<{ excluded: number[]; released: number[] }> {
  if (inFlight) {
    rerunRequested = true;
    return inFlight;
  }
  const run = async () => {
    try {
      let result = await runDecisionInboxSync(deps);
      while (rerunRequested) {
        rerunRequested = false;
        result = await runDecisionInboxSync(deps);
      }
      return result;
    } finally {
      inFlight = null;
    }
  };
  inFlight = run();
  return inFlight;
}

/**
 * Ask for a reconcile after a person decided something. Fire-and-forget: a
 * failure is logged and the periodic sync picks it up.
 *
 * @param reason - What happened, for the log / 契機
 * @param deps - Collaborators (tests) / 依存
 */
export function requestDecisionInboxReconcile(
  reason: string,
  deps: DecisionInboxDeps = productionDeps,
): void {
  void syncDecisionInbox(deps).catch((err) =>
    logger.warn({ err, reason }, 'decision inbox reconcile failed — the periodic sync retries'),
  );
}

/**
 * {@link requestDecisionInboxReconcile} on the caller's own Prisma client —
 * for decision points (a PR approved, merged, closed or reviewed on GitHub)
 * that already hold one, so a test faking that client never reaches the app DB.
 *
 * @param db - The caller's Prisma client / 呼び出し側のPrismaクライアント
 * @param reason - What happened, for the log / 契機
 */
export function requestDecisionInboxReconcileOn(
  db: InstanceType<typeof PrismaClient>,
  reason: string,
): void {
  requestDecisionInboxReconcile(reason, {
    inbox: createPrismaInboxStore(db),
    exclusions: createPrismaExclusionStore(db),
    fetchState: ghPrStateFetcher,
  });
}

/**
 * Tasks the inbox currently holds out of auto-run, for the `held` survey so
 * ラピ does not report them twice.
 *
 * @returns Task ids with a live inbox exclusion and the flag set / 受付箱が除外中のタスクID
 */
export async function listInboxHeldTaskIds(): Promise<number[]> {
  return listInboxHeldTaskIdsFrom();
}

const SYNC_INTERVAL_MS = 60_000;
let timer: ReturnType<typeof setInterval> | null = null;

/**
 * Start the periodic sync (one pass now, then every minute); a failed pass never stops the timer.
 *
 * @param intervalMs - Period / 周期
 * @param deps - Collaborators (tests) / 依存
 */
export function startDecisionInboxScheduler(
  intervalMs: number = SYNC_INTERVAL_MS,
  deps: DecisionInboxDeps = productionDeps,
): void {
  if (timer) return;
  const run = () => requestDecisionInboxReconcile('timer', deps);
  run();
  timer = setInterval(run, intervalMs);
}

/** Stop the periodic sync. */
export function stopDecisionInboxScheduler(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
