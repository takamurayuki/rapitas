/**
 * process-tree-kill
 *
 * Windows process-tree enumeration for robust teardown of launched app
 * processes. `taskkill /T` walks live parent links only — when an
 * intermediate process dies first (e.g. tauri-cli exiting while its
 * BeforeDevCommand `pnpm dev` subtree keeps running), the orphaned subtree
 * is unreachable from the root and survives the kill. This module builds the
 * target set from a full process snapshot instead: BFS descendants of the
 * root PLUS any process whose command line references the launch worktree.
 * Not responsible for issuing the kill or the port-3001 guard — see
 * agent-process-tracker.ts.
 */
import { createLogger } from '../../config/logger';
import './process-kill/child-process-binding';
import { identityMismatch, readTableSync } from '../../../scripts/process-kill/verified-kill.cjs';
import type { ProcessIdentity } from './process-kill/verified-kill';

const logger = createLogger('process-tree-kill');

/** One process from a system snapshot. */
export interface ProcessSnapshotEntry {
  pid: number;
  ppid: number;
  cmd: string;
  /** Creation time as UTC ticks (verified-kill.cjs unit); absent in old fixtures. */
  birth?: string;
  /** Executable name, e.g. `bun.exe`. */
  exe?: string;
  /** Same as `exe`; the name safe-kill-targets checks (Win32_Process.Name). */
  name?: string;
}

/**
 * Whether `child` may be a child of `parent`: a child born before its parent
 * belongs to an earlier holder of the parent's PID.
 */
function plausibleChild(child: ProcessSnapshotEntry, parent: ProcessSnapshotEntry | undefined) {
  if (!parent?.birth || !child.birth) return false;
  if (!/^\d+$/.test(child.birth) || !/^\d+$/.test(parent.birth)) return false;
  return BigInt(child.birth) >= BigInt(parent.birth);
}

/**
 * Take a full process snapshot (pid / parent pid / command line) on Windows.
 *
 * @returns Snapshot entries, or [] when enumeration fails (fail-soft — the
 *          caller falls back to a plain `taskkill /T`) / 取得失敗時は空配列
 */
export function listWindowsProcessSnapshot(): ProcessSnapshotEntry[] {
  try {
    // NOTE: Now read through verified-kill.cjs so every entry carries birth
    // and exe; a kill decided from this snapshot can then be verified.
    return readTableSync({ timeoutMs: 15_000 }).rows.map((r) => ({
      pid: r.pid,
      ppid: r.ppid,
      cmd: r.cmd,
      birth: r.birth,
      exe: r.exe,
      ...(r.exe ? { name: r.exe } : {}),
    }));
  } catch (err) {
    logger.debug({ err }, '[process-tree-kill] snapshot enumeration failed');
    return [];
  }
}

/**
 * Walk a process's ancestor chain (parent, grandparent, ...) via the
 * snapshot's pid->ppid links.
 *
 * @param snapshot - Full process snapshot / プロセススナップショット
 * @param pid - Process whose lineage to walk / 起点PID
 * @returns Every ancestor pid, `pid` itself excluded / 祖先PID集合（自身は含まない）
 */
function collectAncestors(snapshot: ProcessSnapshotEntry[], pid: number): Set<number> {
  const parentOf = new Map<number, number>();
  for (const e of snapshot) parentOf.set(e.pid, e.ppid);
  const ancestors = new Set<number>();
  let cur = parentOf.get(pid);
  // guard against a pid->ppid cycle in a malformed/racy snapshot
  while (cur !== undefined && cur !== 0 && !ancestors.has(cur)) {
    ancestors.add(cur);
    cur = parentOf.get(cur);
  }
  return ancestors;
}

/**
 * Compute the kill-target set for a launched app's teardown.
 *
 * Includes every snapshot descendant of `rootPid` and — when `workdir` points
 * inside a `.worktrees` checkout — every process whose command line contains
 * that path (catches subtrees orphaned by a dead intermediate parent).
 * The `.worktrees` restriction is deliberate: a main-checkout path would also
 * match the user's own editors/dev servers for that project.
 *
 * The workdir substring match is command-line based, so it can also catch an
 * ANCESTOR of the calling process — e.g. the shell that invoked it, if the
 * worktree path happens to appear in that shell's own command line (observed
 * task 897: `bun <script-with-the-workdir-path-embedded>` matches itself).
 * `taskkill /T` on that ancestor recursively kills its whole descendant
 * subtree, which includes the caller — self-termination via a proxy target,
 * not a direct one, so excluding only `process.pid` does not prevent it. The
 * same proxy-kill risk applies to the launched app's OWN root: with
 * `shell:true`, `rootPid` is typically an intermediate shell, and if ITS
 * ancestor chain also happens to match the workdir substring (e.g. a parent
 * shell that `cd`'d into the worktree before spawning it), that ancestor
 * would be added as a target and `/T` would tear down the legitimate root
 * along with it via the same proxy mechanism. Both the calling process's
 * lineage and the launch root's lineage are therefore excluded from the
 * workdir-matched set — not just `process.pid`/`rootPid` themselves.
 *
 * @param snapshot - Full process snapshot / プロセススナップショット
 * @param rootPid - Spawned root process id / 起動ルートのPID
 * @param workdir - Launch working directory, if known / 起動時の作業ディレクトリ
 * @param spare - Pids the workdir match must never take: live agents and
 *        their children (see {@link withDescendants}) / 照合から外すPID
 * @returns Target pids, root excluded (the caller decides whether the root
 *          itself is alive and killable) / ルートを除く対象PID集合
 */
export function collectKillTargets(
  snapshot: ProcessSnapshotEntry[],
  rootPid: number,
  workdir?: string,
  spare: ReadonlySet<number> = new Set(),
): Set<number> {
  const targets = new Set<number>();

  const byPid = new Map(snapshot.map((e) => [e.pid, e]));
  const childrenByParent = new Map<number, ProcessSnapshotEntry[]>();
  for (const e of snapshot) {
    const siblings = childrenByParent.get(e.ppid);
    if (siblings) siblings.push(e);
    else childrenByParent.set(e.ppid, [e]);
  }
  const queue = [rootPid];
  while (queue.length > 0) {
    const cur = queue.shift();
    if (cur === undefined) break;
    for (const child of childrenByParent.get(cur) ?? []) {
      if (targets.has(child.pid)) continue; // PID-reuse cycle guard
      if (!plausibleChild(child, byPid.get(cur))) continue;
      targets.add(child.pid);
      queue.push(child.pid);
    }
  }

  if (workdir && workdir.includes('.worktrees')) {
    const protectedAncestors = collectAncestors(snapshot, process.pid);
    const protectedRootAncestors = collectAncestors(snapshot, rootPid);
    for (const e of snapshot) {
      if (
        e.pid !== rootPid &&
        e.cmd.includes(workdir) &&
        // NOTE: A live agent CLI names its worktree on its own command line
        // (`codex exec --cd <worktree>`); the runtime launcher's sweep killed
        // a running verifier that way, five times in a row (task 1527,
        // 2026-11-22). Live agents and their children are never matched.
        !spare.has(e.pid) &&
        !protectedAncestors.has(e.pid) &&
        !protectedRootAncestors.has(e.pid)
      ) {
        targets.add(e.pid);
      }
    }
  }

  // Apply ancestry protection to the final set, including BFS/cyclic snapshots.
  for (const pid of collectAncestors(snapshot, process.pid)) targets.delete(pid);
  for (const pid of collectAncestors(snapshot, rootPid)) targets.delete(pid);
  targets.delete(rootPid);
  targets.delete(process.pid); // never self-terminate the backend
  return targets;
}

/**
 * Capture a process's descendants RIGHT NOW, for a kill that happens later.
 *
 * `collectKillTargets` can only follow parent links that still exist. An agent
 * CLI often exits while a command it launched keeps running, and once the
 * intermediate shell exits too the survivor is unreachable from the root —
 * neither `taskkill /T` nor a later snapshot walk can find it. Observed
 * 2026-08-23: an agent left `find / -maxdepth 6 -iname system.dic` scanning the
 * whole drive for 15 minutes (781 CPU-seconds) after its parent had gone.
 *
 * Callers snapshot at teardown-decision time and pass the result to
 * killProcessTreeSafely, which kills whatever is still alive after the grace
 * period. Returns an empty set when the root is already gone (nothing to walk)
 * or on enumeration failure.
 *
 * @param rootPid - Process whose descendants should be remembered. / 対象プロセス
 * @param workdir - Optional launch cwd for command-line orphan matching. / 起動時cwd
 * @returns Descendant identities known at call time. / 呼び出し時点の子孫の身元
 */
export function captureDescendants(
  rootPid: number,
  workdir?: string,
  rootIdentity?: ProcessIdentity | null,
): ProcessIdentity[] {
  if (process.platform !== 'win32') return [];
  const snapshot = listWindowsProcessSnapshot();
  if (snapshot.length === 0) return [];
  return toIdentities(
    snapshot,
    collectKillTargets(snapshot, verifiedWalkRoot(snapshot, rootPid, rootIdentity), workdir),
  );
}

/**
 * The root to walk descendants from: `rootPid`, unless its spawn record no
 * longer matches the snapshot (the PID was reused), then -1 so only the
 * command-line matches remain. A reused root's children belong to someone
 * else (task 1575, R2).
 *
 * @param snapshot - Process snapshot / プロセス一覧
 * @param rootPid - Agent CLI pid / エージェント CLI の PID
 * @returns Root pid to walk, or -1 / 辿る起点の PID
 */
export function verifiedWalkRoot(
  snapshot: ProcessSnapshotEntry[],
  rootPid: number,
  recorded?: ProcessIdentity | null,
): number {
  const row = snapshot.find((e) => e.pid === rootPid);
  const mismatch =
    !recorded || recorded.pid !== rootPid
      ? 'no-identity'
      : !row
        ? snapshot.length
          ? 'gone'
          : 'table-unavailable'
        : identityMismatch(
            recorded,
            {
              ...row,
              birth: row.birth ?? '',
              exe: row.exe ?? '',
            },
            true,
          );
  if (mismatch && mismatch !== 'gone')
    logger.warn(
      { pid: rootPid, result: 'unresolved', why: mismatch },
      '[process-tree-kill] root not verified',
    );
  return mismatch === null ? rootPid : -1;
}

/**
 * Identities for snapshot pids, so a later kill can verify them.
 *
 * @param snapshot - Snapshot the pids came from / 取得元の一覧
 * @param pids - Selected pids / 選んだ PID
 * @returns Identities with birth and exe / 起動時刻と実行ファイル名つきの身元
 */
export function toIdentities(
  snapshot: ProcessSnapshotEntry[],
  pids: Iterable<number>,
): ProcessIdentity[] {
  const byPid = new Map(snapshot.map((e) => [e.pid, e]));
  const out: ProcessIdentity[] = [];
  for (const pid of pids) {
    const e = byPid.get(pid);
    if (e?.birth && e.exe) out.push({ pid, birth: e.birth, exe: e.exe, cmd: e.cmd, spec: 'known' });
  }
  return out;
}

/**
 * The given pids plus every descendant reachable through live parent links in
 * the snapshot.
 *
 * @param snapshot - Full process snapshot / プロセススナップショット
 * @param roots - Starting pids / 起点のPID
 * @returns The roots and their descendants / 起点と子孫のPID集合
 */
export function withDescendants(
  snapshot: ProcessSnapshotEntry[],
  roots: Iterable<number>,
): Set<number> {
  const byPid = new Map(snapshot.map((e) => [e.pid, e]));
  const children = new Map<number, ProcessSnapshotEntry[]>();
  for (const e of snapshot) {
    const list = children.get(e.ppid);
    if (list) list.push(e);
    else children.set(e.ppid, [e]);
  }
  const out = new Set<number>();
  const queue = [...roots];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    if (out.has(cur)) continue;
    out.add(cur);
    for (const child of children.get(cur) ?? []) {
      // 保護対象は親の時刻を確認できない場合も除外する。
      const parent = byPid.get(cur);
      if (!parent?.birth || !child.birth || plausibleChild(child, parent)) queue.push(child.pid);
    }
  }
  return out;
}

/**
 * Whether a kill needs a Windows process snapshot: to find the tree when no
 * descendants were captured, and always for a workdir sweep.
 *
 * NOTE: The snapshot used to be skipped whenever `knownTargets` was given, so
 * the post-exit reap (which passes both) silently never swept its worktree
 * (2026-11-22).
 *
 * @param platform - process.platform / 実行プラットフォーム
 * @param opts - The kill options / 停止オプション
 * @returns True when a snapshot must be taken / スナップショットが必要なら true
 */
export function needsProcessSnapshot(
  platform: string,
  opts: { workdir?: string; knownTargets?: Iterable<number> },
): boolean {
  if (platform !== 'win32') return false;
  return !opts.knownTargets || !!opts.workdir;
}
