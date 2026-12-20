/**
 * process-kill/verified-kill
 *
 * Backend entry point to the shared identity-verified kill
 * (scripts/process-kill/verified-kill.cjs): routes refusals to the backend
 * logger and adds the ChildProcess helpers agent runners use. Not responsible
 * for the decision rules, which live in the shared module so dev.js applies
 * exactly the same ones.
 */
import type { ChildProcess } from 'child_process';
import './child-process-binding';
import { createLogger } from '../../../config/logger';
import {
  appendKillAudit,
  awaitSpawnIdentity,
  getSpawnIdentity,
  READ_ASYNC_TIMEOUT_MS,
  READ_BATCH_MS,
  recordSpawnIdentity,
  spawnIdentity,
  verifiedKill,
  verifiedKillSync,
} from '../../../../scripts/process-kill/verified-kill.cjs';
import type {
  ExactIdentity,
  KillDeps,
  KillOutcome,
  KillReport,
  KillRequest,
  ProcessIdentity,
  ProcessRow,
  ProcessTable,
  SpawnRecord,
} from '../../../../scripts/process-kill/verified-kill.cjs';

export type {
  ExactIdentity,
  KillDeps,
  KillReport,
  KillRequest,
  ProcessIdentity,
  ProcessRow,
  ProcessTable,
  SpawnRecord,
};
export { getSpawnIdentity, recordSpawnIdentity, spawnIdentity };

const logger = createLogger('verified-kill');

const warn = (msg: string, detail: unknown): void => {
  logger.warn({ detail }, msg);
};

/**
 * Kill identity-verified targets synchronously; refusals go to the logger.
 *
 * @param request - Targets and context / 対象と文脈
 * @param deps - Test injection / テスト用の注入
 * @returns Per-target outcome / 対象ごとの結果
 */
export function killVerifiedSync(request: KillRequest, deps: KillDeps = {}): KillReport {
  return verifiedKillSync(request, { warn, ...deps });
}

/**
 * Async {@link killVerifiedSync}; does not block the event loop.
 *
 * @param request - Targets and context / 対象と文脈
 * @param deps - Test injection / テスト用の注入
 * @returns Per-target outcome / 対象ごとの結果
 */
export function killVerified(request: KillRequest, deps: KillDeps = {}): Promise<KillReport> {
  return verifiedKill(request, { warn, ...deps });
}

/**
 * Root refusals that mean "could not verify the PID". Our own live handle is
 * still safe to use then: it never refers to a reused PID. Protection
 * refusals (backend, 3001, system names) are not here: those are never
 * stopped, not even through the handle.
 */
const HANDLE_FALLBACK = new Set([
  'table-unavailable',
  'budget-exceeded',
  'kill-timeout',
  'no-kill-result',
  'birth-mismatch',
  'exe-mismatch',
  'identity-changed',
  'no-identity',
]);

/** Slack on top of the read budget so the stop never gives up in the same tick the read finishes. */
export const IDENTITY_WAIT_MARGIN_MS = 800;

/**
 * Max wait at kill time for the spawn-time identity read.
 *
 * NOTE: Derived, not a literal: the read ceiling (READ_ASYNC_TIMEOUT_MS) starts after the batch window
 * (READ_BATCH_MS), and this wait starts at kill time, never before spawn. So the wait must cover
 * ceiling + batch window + margin, or it gives up before a slow read that would still succeed (task 1912).
 * Deriving it keeps it following the ceiling if that is changed. The caller already has its result; only
 * the stop waits.
 */
export const IDENTITY_WAIT_MS = READ_ASYNC_TIMEOUT_MS + READ_BATCH_MS + IDENTITY_WAIT_MARGIN_MS;

type KillableChild = Pick<ChildProcess, 'pid' | 'kill' | 'exitCode' | 'signalCode'>;

/** Options for {@link killChildTreeVerified} and {@link killChildTreeVerifiedAsync}. */
export interface ChildKillOptions {
  /** How long to wait for a pending identity read. Defaults to IDENTITY_WAIT_MS. */
  identityWaitMs?: number;
  /** Test injection for the shared kill and the audit. */
  deps?: KillDeps;
}

function isRunning(child: Pick<ChildProcess, 'exitCode' | 'signalCode'>): boolean {
  return child.exitCode === null && child.signalCode === null;
}

/**
 * The rule when the PID cannot be verified (task 1575, Q1): never kill by PID.
 * A live root is stopped through our handle (`killed-by-handle`); its
 * descendants are not reachable safely and are audited as `unresolved` for
 * the phase-end sweep and the owner watch to collect.
 */
function stopUnverified(
  child: KillableChild,
  source: string,
  reason: string | undefined,
  why: string,
  deps: KillDeps,
): KillReport {
  const live = isRunning(child);
  const pid = child.pid ?? 0;
  const targets: KillOutcome[] = [
    {
      spec: 'root',
      pid,
      name: '',
      birth: '',
      result: live ? 'killed-by-handle' : 'gone',
      why,
    },
    { spec: 'descendants', pid: 0, name: '', birth: '', result: 'unresolved', why },
  ];
  logger.warn(
    { pid, source, why, handleKill: live },
    '[verified-kill] PID not verified; not killing by PID',
  );
  (deps.audit ?? appendKillAudit)(
    {
      ts: new Date().toISOString(),
      kind: 'self',
      source,
      reason: reason ? `${reason} (${why})` : why,
      command: `child-handle kill pid=${pid} source=${source}`,
      backendPolicy: 'protect',
      targets,
      host: { pid: process.pid, role: 'backend' },
    },
    {},
  );
  if (live) {
    try {
      child.kill('SIGKILL');
    } catch (err) {
      logger.warn({ err, pid }, '[verified-kill] child handle kill failed');
    }
  }
  return { killed: [], targets };
}

function afterVerified(
  child: KillableChild,
  source: string,
  reason: string | undefined,
  report: KillReport,
  deps: KillDeps,
): KillReport {
  const root = report.targets.find((t) => t.spec === 'root');
  if (
    root &&
    root.result !== 'killed' &&
    root.result !== 'gone' &&
    HANDLE_FALLBACK.has(root.why ?? '')
  ) {
    const fallback = stopUnverified(child, source, reason, root.why ?? 'unverified', deps);
    return { killed: report.killed, targets: [...report.targets, ...fallback.targets] };
  }
  return report;
}

function rootTarget(identity: ExactIdentity): ProcessIdentity {
  return { pid: identity.pid, birth: identity.birth, exe: identity.exe, spec: 'root' };
}

/**
 * Kill a child we spawned and its descendants, after checking that its PID
 * still belongs to it (exact identity recorded at spawn). Sync: a read still
 * pending counts as unverified.
 *
 * @param child - Spawned child / 起動した子プロセス
 * @param source - Caller label for the audit / 監査用の呼び出し元
 * @param reason - Why it is stopped / 停止の理由
 * @param opts - Test injection / テスト用の注入
 * @returns Per-target outcome / 対象ごとの結果
 */
export function killChildTreeVerified(
  child: KillableChild,
  source: string,
  reason?: string,
  opts: ChildKillOptions = {},
): KillReport {
  const deps = opts.deps ?? {};
  const rec = getSpawnIdentity(child);
  if (!rec || rec.state !== 'ready' || !rec.identity) {
    const why = !rec
      ? 'no-spawn-identity'
      : rec.state === 'pending'
        ? 'identity-pending'
        : (rec.why ?? 'no-spawn-identity');
    return stopUnverified(child, source, reason, why, deps);
  }
  const report = killVerifiedSync(
    { targets: [rootTarget(rec.identity)], tree: true, source, reason },
    deps,
  );
  return afterVerified(child, source, reason, report, deps);
}

/**
 * Async {@link killChildTreeVerified}: waits (bounded) for a pending identity.
 *
 * @param child - Spawned child / 起動した子プロセス
 * @param source - Caller label for the audit / 監査用の呼び出し元
 * @param reason - Why it is stopped / 停止の理由
 * @param opts - Identity wait and test injection / 待ち時間と注入
 * @returns Per-target outcome / 対象ごとの結果
 */
export async function killChildTreeVerifiedAsync(
  child: KillableChild,
  source: string,
  reason?: string,
  opts: ChildKillOptions = {},
): Promise<KillReport> {
  const deps = opts.deps ?? {};
  const { identity, why } = await awaitSpawnIdentity(
    child,
    opts.identityWaitMs ?? IDENTITY_WAIT_MS,
  );
  if (!identity) return stopUnverified(child, source, reason, why ?? 'no-spawn-identity', deps);
  const report = await killVerified(
    { targets: [rootTarget(identity)], tree: true, source, reason },
    deps,
  );
  return afterVerified(child, source, reason, report, deps);
}
