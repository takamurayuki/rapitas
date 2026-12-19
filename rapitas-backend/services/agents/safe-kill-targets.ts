/**
 * safe-kill-targets
 *
 * Decides which PIDs may be a `taskkill /F /T` root on Windows. A recorded PID can
 * outlive its process and be handed by the OS to an unrelated one; killing that PID
 * with /T took down explorer.exe, the terminal and the desktop app on 2026-11-27 and
 * 2026-11-29. Only processes the agents themselves start may be a root, and the
 * session's own processes never may. Not responsible for issuing the kill.
 */
import type { ProcessSnapshotEntry } from './process-tree-kill';

/** Executables an agent run starts and may leave behind; the only allowed kill roots. */
const AGENT_PROCESS_NAMES = new Set([
  'node.exe',
  'bun.exe',
  'claude.exe',
  'codex.exe',
  'gemini.exe',
  'cmd.exe',
  'powershell.exe',
  'pwsh.exe',
  'bash.exe',
  'sh.exe',
  'git.exe',
  'rg.exe',
  'python.exe',
  'esbuild.exe',
  'cargo.exe',
  'rustc.exe',
  // Auxiliary CLI job launcher (utils/ai-client/windows-aux-job-binary.ts).
  'aux-job-launcher.exe',
]);

/**
 * Name the given PIDs with one cheap `tasklist /FI "PID eq N"` each, for callers that
 * hold no snapshot. A full Win32_Process snapshot per kill blocked the event loop
 * (41 lag entries on 2026-10-13), so it is not taken just to read names.
 *
 * @param pids - PIDs to name / 名前を調べる PID
 * @param run - Synchronous command runner returning stdout / 同期実行の関数
 * @returns Snapshot-shaped entries for the PIDs found / 見つかった PID の一覧
 */
export function namePidsWithTasklist(
  pids: Iterable<number>,
  run: (command: string) => string,
): ProcessSnapshotEntry[] {
  const out: ProcessSnapshotEntry[] = [];
  for (const pid of pids) {
    let text = '';
    try {
      text = run(`tasklist /FO CSV /NH /FI "PID eq ${pid}"`);
    } catch {
      continue;
    }
    for (const line of text.split(/\r?\n/)) {
      const cells = line.includes('","')
        ? line.replace(/^"|"$/g, '').split('","')
        : line.trim().split(/\s+/);
      if (cells.length >= 2 && cells[1] === String(pid)) {
        out.push({ pid, ppid: 0, cmd: '', name: cells[0] });
        break;
      }
    }
  }
  return out;
}

/** One refused PID and why it was not killed. */
export interface RefusedKillTarget {
  pid: number;
  /** Executable name from the snapshot, null when the PID was not in it. / 実行ファイル名 */
  name: string | null;
  reason: 'not-in-snapshot' | 'not-an-agent-process';
}

/**
 * PIDs of a process table that are not agent executables, to be spared by a kill.
 *
 * @param rows - Process table rows / プロセス表の行
 * @returns PIDs that must not be killed / 停止してはいけない PID
 */
export function nonAgentPids(rows: readonly { pid: number; exe?: string }[]): number[] {
  const entries = rows.map((r) => ({ pid: r.pid, ppid: 0, cmd: '', name: r.exe }));
  return partitionKillTargets(
    entries,
    entries.map((e) => e.pid),
  ).refused.map((r) => r.pid);
}

/**
 * Split candidate kill roots into the ones that may be killed and the ones refused.
 *
 * @param snapshot - Process snapshot with executable names / 名前付きのプロセス一覧
 * @param targets - Candidate PIDs to kill with /T / 停止候補の PID
 * @returns Safe PIDs (input order) and refused ones with reasons / 停止してよい PID と拒否した PID
 */
export function partitionKillTargets(
  snapshot: readonly ProcessSnapshotEntry[],
  targets: Iterable<number>,
): { safe: number[]; refused: RefusedKillTarget[] } {
  const byPid = new Map(snapshot.map((e) => [e.pid, e]));
  const safe: number[] = [];
  const refused: RefusedKillTarget[] = [];
  for (const pid of targets) {
    const entry = byPid.get(pid);
    // NOTE: Not in the snapshot means we cannot say what it is now — refuse rather
    // than kill blind (the old fallback ran a plain `taskkill /T` here).
    if (!entry) {
      refused.push({ pid, name: null, reason: 'not-in-snapshot' });
      continue;
    }
    const name = (entry.name ?? '').toLowerCase();
    if (!AGENT_PROCESS_NAMES.has(name)) {
      refused.push({ pid, name: entry.name ?? null, reason: 'not-an-agent-process' });
      continue;
    }
    safe.push(pid);
  }
  return { safe, refused };
}
