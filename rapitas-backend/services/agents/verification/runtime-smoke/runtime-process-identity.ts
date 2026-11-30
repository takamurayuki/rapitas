import { normExe } from '../../../../../scripts/process-kill/verified-kill.cjs';

/** 所有の照合に使う OS のプロセス情報。 */
export interface RuntimeProcessIdentity {
  pid: number;
  parentPid: number;
  /** OS process creation identity, not the time the record was saved. */
  birth: string;
  exe?: string;
  command: string;
}

export function isRuntimeProcessIdentity(value: unknown): value is RuntimeProcessIdentity {
  if (!value || typeof value !== 'object') return false;
  const item = value as RuntimeProcessIdentity;
  return (
    Number.isInteger(item.pid) &&
    item.pid > 0 &&
    Number.isInteger(item.parentPid) &&
    item.parentPid >= 0 &&
    typeof item.birth === 'string' &&
    /^\d+$/.test(item.birth) &&
    (item.exe === undefined || typeof item.exe === 'string') &&
    typeof item.command === 'string' &&
    item.command.length > 0
  );
}

export function sameRuntimeProcess(
  recorded: RuntimeProcessIdentity,
  current: RuntimeProcessIdentity,
): boolean {
  return (
    recorded.pid === current.pid &&
    recorded.birth.length > 0 &&
    recorded.birth === current.birth &&
    !runtimeExecutableMismatch(recorded, current) &&
    recorded.command.length > 0 &&
    recorded.command === current.command
  );
}

export function runtimeExecutableMismatch(
  recorded: { exe?: string },
  current: { exe?: string },
): 'missing-exe' | 'exe-mismatch' | undefined {
  if (process.platform !== 'win32') return;
  const expected = normExe(recorded.exe);
  const observed = normExe(current.exe);
  if (!expected || !observed) return 'missing-exe';
  if (expected !== observed) return 'exe-mismatch';
}

/**
 * Extend a previously proven tree using current parent links. A reused PID
 * cannot be a seed, and previously captured orphans retain their own identity.
 * Callers must obtain the initial root identity immediately after their spawn.
 */
export function extendOwnedRuntimeTree(
  recorded: RuntimeProcessIdentity[],
  snapshot: RuntimeProcessIdentity[],
): RuntimeProcessIdentity[] {
  const byPid = new Map(snapshot.map((item) => [item.pid, item]));
  const owned = new Map(recorded.map((item) => [item.pid, item]));
  const live = new Set<number>();
  for (const item of recorded) {
    const current = byPid.get(item.pid);
    if (current && sameRuntimeProcess(item, current)) live.add(item.pid);
  }
  let changed = true;
  while (changed) {
    changed = false;
    for (const item of snapshot) {
      if (owned.has(item.pid) || !live.has(item.parentPid) || !item.birth || !item.command)
        continue;
      if (process.platform === 'win32' && !item.exe) continue;
      const parent = owned.get(item.parentPid)!;
      // Parent ids survive parent exit and can later refer to a reused PID.
      // OS birth values use integer ticks in one common unit per snapshot.
      if (
        !/^\d+$/.test(item.birth) ||
        !/^\d+$/.test(parent.birth) ||
        BigInt(item.birth) < BigInt(parent.birth)
      )
        continue;
      owned.set(item.pid, item);
      live.add(item.pid);
      changed = true;
    }
  }
  return [...owned.values()];
}

/**
 * A missing snapshot is unknown, never evidence that every process exited.
 * Unknown/protected targets block the entire stop operation.
 *
 * NOTE: A reused PID (same number, different birth or command) proves the
 * recorded process exited, so it now counts as exited instead of blocking the
 * stop. It used to return `identity-mismatch`: task 1521's dev-all started
 * short-lived helpers, Windows reused one helper's PID, and the stop gave up on
 * the whole tree — the real dev-all kept running and holding its lock, and the
 * worktree stayed quarantined (2026-11-21). The new holder is never in `alive`,
 * so it is never signalled, and terminateRuntimeIdentities re-checks the birth
 * of every handle before signalling.
 */
export function inspectOwnedRuntimeTree(
  recorded: RuntimeProcessIdentity[],
  snapshot: RuntimeProcessIdentity[] | null,
  protectedPids: ReadonlySet<number>,
): { safe: boolean; alive: RuntimeProcessIdentity[]; reason?: string } {
  if (!snapshot || recorded.length === 0)
    return { safe: false, alive: [], reason: 'identity-unavailable' };
  const byPid = new Map(snapshot.map((item) => [item.pid, item]));
  const alive: RuntimeProcessIdentity[] = [];
  for (const item of recorded) {
    const current = byPid.get(item.pid);
    if (!current) continue;
    if (!sameRuntimeProcess(item, current)) continue;
    if (protectedPids.has(item.pid)) return { safe: false, alive: [], reason: 'protected-process' };
    alive.push(item);
  }
  return { safe: true, alive };
}

/**
 * Build the error message for losing ownership of a server between spawn and
 * readiness. The cause is appended because `protected-process` (a guard
 * preventing a wrong kill) and a benign early exit were otherwise
 * indistinguishable in the log.
 *
 * @param inspected - Result of `inspectOwnedRuntimeTree` / 所有確認の検査結果
 * @returns Message starting with `Server ownership changed during start` / 原因付きエラーメッセージ
 */
export function describeStartOwnershipLoss(inspected: {
  safe: boolean;
  alive: RuntimeProcessIdentity[];
  reason?: string;
}): string {
  const detail = inspected.safe ? 'all tracked processes exited' : inspected.reason || 'unknown';
  return `Server ownership changed during start: ${detail}`;
}

/**
 * Drop recorded processes whose PID now belongs to a different process.
 *
 * A PID whose birth or command changed proves the recorded process exited and
 * Windows handed the number to someone else. During startup that is ordinary:
 * a dev script (trendline's dev-all.mjs) spawns short-lived helpers, and keeping
 * them made the tracker report `identity-mismatch` and abort a healthy launch
 * (task 520, 2026-11-20). The new holder is not added, so it is never signalled.
 * {@link inspectOwnedRuntimeTree} applies the same rule on stop paths.
 *
 * @param recorded - Identities proven earlier / 以前に確認した所有プロセス
 * @param snapshot - Current process snapshot / 現在のプロセス一覧
 * @returns Recorded identities minus those whose PID was reused / PID 再利用分を除いた一覧
 */
export function forgetReusedIdentities(
  recorded: RuntimeProcessIdentity[],
  snapshot: RuntimeProcessIdentity[],
): RuntimeProcessIdentity[] {
  const byPid = new Map(snapshot.map((item) => [item.pid, item]));
  return recorded.filter((item) => {
    const current = byPid.get(item.pid);
    return !current || sameRuntimeProcess(item, current);
  });
}
