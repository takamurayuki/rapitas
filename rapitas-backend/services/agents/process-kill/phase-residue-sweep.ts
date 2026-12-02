/**
 * phase-residue-sweep
 *
 * At the end of a phase (normal close, time limit, operator stop), find
 * processes still running for that task's worktree and stop them after
 * checking their identity; every stop is written to the kill audit. Not
 * responsible for stopping the agent CLI itself (its runner does) or for the
 * decision rules (verified-kill.cjs).
 *
 * Candidates: (a) descendants the run's tracker saw (descendant-tracker keeps
 * them per worktree), still alive with the same birth; (b) processes whose
 * command line names the worktree; (c) Windows only: processes whose cwd is in
 * the worktree and whose in-worktree chain is orphaned (process-cwd/, which
 * documents the limits: not in _base- snapshots, not behind a live parent).
 *
 * Spared: live registered agents (and the worker) with their descendants, the
 * backend and its ancestors, everything matched only by (b) or (c) while the
 * self-verification gate runs in the worktree, and anything born after the
 * phase ended (the next phase may already be starting).
 */
import { existsSync, readdirSync } from 'fs';
import { join } from 'path';
import { createLogger } from '../../../config/logger';
import { isPidAlive } from '../../../utils/common/pid-alive';
import { getActivityStore } from '../../workflow/self-verification-activity/activity-store';
import {
  consumeWorktreeRecords,
  takeWorktreeRecord,
  type TrackedProcess,
} from '../descendant-tracker';
import { withDescendants, type ProcessSnapshotEntry } from '../process-tree-kill';
import {
  decideKillTargets,
  readTable,
  msToTicks,
  identityMismatch,
  appendKillAudit,
  type KillOutcome,
} from '../../../../scripts/process-kill/verified-kill.cjs';
import {
  killVerified,
  type KillReport,
  type KillRequest,
  type ProcessIdentity,
  type ProcessRow,
  type ProcessTable,
} from './verified-kill';
import { findCwdResidue, readProcessCwds, type CwdResidueInput } from './process-cwd';

const logger = createLogger('phase-residue-sweep');

/** Why the phase ended. */
export type PhaseEndReason = 'phase-complete' | 'timeout' | 'operator-stop';

/** Side effects, injectable for tests. */
export interface ResidueSweepDeps {
  takeRecord: (workdir: string, endedAt: number, now: number) => TrackedProcess[];
  consumeRecords?: (workdir: string, confirmed: TrackedProcess[]) => void;
  readTable: () => Promise<ProcessTable>;
  kill: (request: KillRequest) => Promise<KillReport>;
  liveAgentPids: () => number[];
  isSelfVerificationActive: (workdir: string) => boolean;
  now: () => number;
  audit?: typeof appendKillAudit;
  /** Working-directory reader; omitted = no cwd matching. */
  readCwds?: CwdResidueInput['readCwds'];
}

const PID_DIR = join(process.cwd(), '.agent-pids');

/** Live registered agent/worker pids, read from the PID files. */
function liveRegisteredPids(): number[] {
  try {
    if (!existsSync(PID_DIR)) return [];
    return readdirSync(PID_DIR)
      .map((f) => /-(\d+)\.pid$/.exec(f)?.[1])
      .filter((v): v is string => !!v)
      .map(Number)
      .filter((p) => Number.isInteger(p) && p > 0 && isPidAlive(p));
  } catch {
    return [];
  }
}

/** Production side effects; exported so the wiring can be tested. */
export const liveDeps: ResidueSweepDeps = {
  readCwds: readProcessCwds,
  takeRecord: takeWorktreeRecord,
  consumeRecords: consumeWorktreeRecords,
  readTable: () => readTable({ withPort: true, timeoutMs: 15_000 }),
  kill: killVerified,
  liveAgentPids: liveRegisteredPids,
  isSelfVerificationActive: (workdir) => {
    try {
      return getActivityStore().isActiveForWorktree(workdir);
    } catch {
      return false;
    }
  },
  now: Date.now,
};

/** True for a per-task worktree path (…/.worktrees/<name>), never a primary checkout. */
export function isTaskWorktreePath(dir: string | undefined | null): dir is string {
  return !!dir && /[\\/]\.worktrees[\\/][^\\/]+[\\/]?$/.test(dir);
}

function namesWorktree(cmd: string, workdir: string): boolean {
  const c = cmd.toLowerCase().replace(/\//g, '\\');
  const w = workdir.toLowerCase().replace(/\//g, '\\').replace(/\\+$/, '');
  let at = c.indexOf(w);
  while (at >= 0) {
    const after = c[at + w.length] ?? '';
    const before = c[at - 1] ?? '';
    if ((!before || /[\s"'=]/.test(before)) && (!after || /[\s"'\\]/.test(after))) return true;
    at = c.indexOf(w, at + w.length);
  }
  return false;
}

function noteUnresolved(
  workdir: string,
  source: string,
  now: number,
  targets: KillOutcome[],
  deps: ResidueSweepDeps,
): void {
  if (!targets.length) return;
  logger.warn({ workdir, targets }, '[phase-residue] 残存または停止対象の身元を確認できません');
  (deps.audit ?? appendKillAudit)({
    ts: new Date(now).toISOString(),
    kind: 'self',
    source,
    reason: workdir,
    command: 'phase-residue recheck',
    backendPolicy: 'protect',
    targets,
    host: { pid: process.pid, role: 'backend' },
  });
}

/**
 * Stop what a finished phase left running in its worktree.
 *
 * @param workdir - The task worktree / タスクの worktree
 * @param opts.reason - How the phase ended / フェーズの終わり方
 * @param opts.phaseEndedAt - When it ended (default now) / 終了時刻
 * @param deps - Side effects / 副作用
 * @returns The kill report, or null when nothing was a candidate / 結果
 */
export async function sweepPhaseResidue(
  workdir: string | null | undefined,
  opts: { reason: PhaseEndReason; phaseEndedAt?: number },
  deps: ResidueSweepDeps = liveDeps,
): Promise<KillReport | null> {
  if (!isTaskWorktreePath(workdir)) return null;
  const endedAt = opts.phaseEndedAt ?? deps.now();
  const cutoff = BigInt(msToTicks(endedAt));
  const source = `phase-residue:${opts.reason}`;
  const recorded = deps.takeRecord(workdir, endedAt, deps.now());
  const unresolved: KillOutcome[] = [];
  const unresolvedFor = (pid: number, spec: string, why: string, row?: ProcessRow) => {
    unresolved.push({
      pid,
      spec,
      why,
      result: 'unresolved',
      name: row?.exe ?? '',
      birth: row?.birth ?? '',
    });
  };
  let table: ProcessTable;
  try {
    table = await deps.readTable();
  } catch (err) {
    unresolvedFor(0, 'snapshot', `table-unavailable: ${String(err)}`);
    noteUnresolved(workdir, source, deps.now(), unresolved, deps);
    return null;
  }
  if (table.portOwnersKnown === false) {
    unresolvedFor(0, 'snapshot', 'port-owners-unavailable');
    noteUnresolved(workdir, source, deps.now(), unresolved, deps);
    return null;
  }
  const rows = table.rows;
  const byPid = new Map(rows.map((r) => [r.pid, r]));
  const snapshot: ProcessSnapshotEntry[] = rows.map((r) => ({ ...r }));
  const spare = withDescendants(snapshot, deps.liveAgentPids());
  const rejected = new Set<number>();
  const absent: TrackedProcess[] = [];

  const picked = new Map<number, ProcessIdentity>();
  const pick = (row: ProcessRow, spec: string) => {
    if (picked.has(row.pid) || spare.has(row.pid) || rejected.has(row.pid)) return;
    if (!/^\d+$/.test(row.birth) || !row.exe) {
      rejected.add(row.pid);
      unresolvedFor(row.pid, spec, 'identity-unavailable', row);
      return;
    }
    if (BigInt(row.birth) > cutoff) return;
    picked.set(row.pid, { pid: row.pid, birth: row.birth, exe: row.exe, cmd: row.cmd, spec });
  };
  for (const p of recorded) {
    if (/^\d+$/.test(p.birth ?? '') && BigInt(p.birth!) > cutoff) continue;
    const row = byPid.get(p.pid);
    if (!row) {
      absent.push(p);
      continue;
    }
    const mismatch = identityMismatch(p, row, true);
    if (mismatch) {
      rejected.add(p.pid);
      unresolvedFor(p.pid, 'recorded', mismatch, row);
    }
  }
  for (const p of recorded) {
    const row = byPid.get(p.pid);
    if (row && identityMismatch(p, row, true) === null) pick(row, 'recorded');
  }
  if (!deps.isSelfVerificationActive(workdir)) {
    for (const row of rows) if (namesWorktree(row.cmd, workdir)) pick(row, 'worktree-cmd');
    const orphans = await findCwdResidue({
      workdir,
      rows,
      portOwners: table.portOwners,
      sparePids: [...spare, ...rejected],
      cutoff,
      readCwds: deps.readCwds,
    });
    for (const row of orphans) pick(row, 'worktree-cwd');
  }
  // Keep all rows for ancestry checks, and never traverse a rejected or
  // protected process to reach a new candidate.
  const expansion = decideKillTargets(
    {
      targets: [...picked.values()],
      tree: true,
      strictBirth: true,
      sparePids: [...spare, ...rejected],
    },
    rows,
    undefined,
    table.portOwners,
  );
  for (const row of expansion.kill) pick(row, 'residue-descendant');
  deps.consumeRecords?.(workdir, absent);
  if (picked.size === 0) {
    noteUnresolved(workdir, source, deps.now(), unresolved, deps);
    return null;
  }
  const report = await deps.kill({
    targets: [...picked.values()],
    sparePids: spare,
    strictBirth: true,
    requirePortOwners: true,
    unverifiedAs: 'unresolved',
    source,
    reason: `processes left in ${workdir} after the phase ended (${opts.reason})`,
    timeoutMs: 15_000,
  });
  try {
    const after = new Map((await deps.readTable()).rows.map((r) => [r.pid, r]));
    for (const target of picked.values()) {
      const row = after.get(target.pid);
      if (!row) continue;
      if (!/^\d+$/.test(row.birth) || !row.exe || (target.cmd && !row.cmd))
        unresolvedFor(target.pid, 'recheck', 'identity-unavailable', row);
      else if (!identityMismatch(target, row, true))
        unresolvedFor(target.pid, 'recheck', 'still-running', row);
    }
    deps.consumeRecords?.(
      workdir,
      recorded.filter((p) => picked.get(p.pid)?.spec === 'recorded' && !after.has(p.pid)),
    );
  } catch (err) {
    unresolvedFor(0, 'recheck', `table-unavailable: ${String(err)}`);
  }
  noteUnresolved(workdir, source, deps.now(), unresolved, deps);
  if (report.killed.length > 0) {
    logger.info(
      { workdir, reason: opts.reason, killed: report.killed },
      '[phase-residue] stopped processes left after the phase',
    );
  }
  return report;
}
