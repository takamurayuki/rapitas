'use strict';
/**
 * process-identity
 *
 * Whether a PID is rapitas-owned work that dev.js may stop.
 * Only answers; it stops nothing.
 */
const devOwner = require('../dev-owner.cjs');

/**
 * @param {{getBackend: Function, getFrontend: Function, owner?: object}} deps -
 *   Live child handles of dev.js / dev.js が持つ子プロセスの取得関数
 * @returns {object} The identity checks / 身元の判定関数
 */
function createProcessIdentity(deps) {
  const { getBackend, getFrontend } = deps;
  const { queryWin32Processes } = deps.owner || devOwner;

  /**
   * Walk up the parent-process chain from `pid` (inclusive), checking whether
   * it or any ancestor (up to `maxDepth` hops) matches a PID in `rootPids`.
   *
   * Needed because `backend`/`frontend` are spawned with `shell: true` and a
   * bare relative command (`bun run dev:stable`, `pnpm run dev`), so the
   * actual long-lived bun.exe/node.exe descendant sits several process-tree
   * levels below the immediately-tracked PID (cmd.exe → bun.exe(run) →
   * bun.exe(index.ts), or pnpm → cmd.exe → node(next) → node(next-server)).
   *
   * @param {number} pid
   * @param {number[]} rootPids
   * @param {number} maxDepth
   * @returns {boolean}
   */
  function isDescendantOfAny(pid, rootPids, maxDepth = 8) {
    let current = pid;
    for (let i = 0; i < maxDepth; i++) {
      if (rootPids.includes(current)) return true;
      const procs = queryWin32Processes(`ProcessId=${current}`);
      if (procs.length === 0) return false;
      const parentPid = Number(procs[0].ParentProcessId);
      if (!Number.isInteger(parentPid) || parentPid <= 0 || parentPid === current) return false;
      current = parentPid;
    }
    return false;
  }

  /**
   * ポートkill前のPID身元確認ガード (Windows専用)。
   *
   * forceKillAllOnPort / killZombieSocketOwners は元々「3000/3001でLISTENしている
   * ものは何であれ kill」していた。開発機で別アプリが偶然同じポートを使っている
   * ケースや、Windowsがポートを別プロセスに再割当てした直後のタイミングでは、
   * rapitas と無関係なプロセスを巻き込んで強制終了しかねない。
   *
   * killStrayBunProcesses() が既に使っている「rapitas を含む CommandLine /
   * ExecutablePath」ヒューリスティックを、kill 対象の識別にも適用する。
   * 対象は rapitas が実際に spawn する既知のプロセス種別
   * (node.exe / bun.exe、および local-LLM サイドカーの llama-server.exe — 通常
   * `~/.rapitas/bin/llama-server.exe` に自動ダウンロードされ、8922番ポートの
   * 回収で forceKillAllOnPort から呼ばれる) に限定する。それ以外、または
   * rapitas 関連と判定できないプロセスは対象外とし、呼び出し側は kill を
   * スキップして警告するだけに留める（オーファンな rapitas ソケット自体の
   * 回収ロジックは変更しない — そこではそもそも生存プロセスが存在しないため、
   * この関数は呼ばれない）。
   *
   * @param {number} pid
   * @returns {boolean} 既知のrapitas管理プロセスかつ rapitas 関連と判定できれば true
   */
  function isRapitasOwnedProcess(pid) {
    const backend = getBackend();
    const frontend = getFrontend();
    if (process.platform !== 'win32') {
      // POSIX 経路 (killStrayBunPosix 等) は ps + grep で既に rapitas スコープ
      // 済みのコマンドラインしか対象にしていないため、ここでは常に true でよい。
      return true;
    }
    // Fast, reliable path first: a descendant of THIS dev.js instance's own
    // currently-tracked backend/frontend is unambiguously rapitas-owned,
    // regardless of what its own CommandLine looks like. Without this, the
    // CommandLine/ExecutablePath heuristic below produces a false negative on
    // exactly the process a health-check retry most needs to be able to kill
    // — the backend it JUST started itself: bun.exe resolves to
    // `C:\Users\<user>\.bun\bin\bun.exe` (no "rapitas" in the path) and is
    // invoked as the bare command `bun index.ts` (no "rapitas" in the visible
    // CommandLine either), so the string match below always misses it. This
    // false negative made `forceKillAllOnPort` refuse to kill a stuck-but-
    // unresponsive backend during retry, permanently wedging the startup
    // (confirmed live: retry attempt 2/2 logged "does not look rapitas-
    // related... refusing to force-kill" for the backend's own bun.exe PID).
    const knownRootPids = [backend && backend.pid, frontend && frontend.pid].filter(
      (p) => typeof p === 'number',
    );
    if (knownRootPids.length > 0 && isDescendantOfAny(pid, knownRootPids)) {
      return true;
    }
    const procs = queryWin32Processes(`ProcessId=${pid}`);
    if (procs.length === 0) {
      // CIM から消えている = 既にプロセスが存在しない。identity 不明として false
      // を返す（呼び出し側は isProcessRunning() で生死を別途判定済み）。
      return false;
    }
    const proc = procs[0];
    const name = (proc.Name || '').toLowerCase();
    const KNOWN_RAPITAS_PROCESS_NAMES = ['node.exe', 'bun.exe', 'llama-server.exe'];
    if (!KNOWN_RAPITAS_PROCESS_NAMES.includes(name)) return false;
    const inspectable = `${proc.CommandLine || ''} ${proc.ExecutablePath || ''}`;
    if (/rapitas[-_/\\]/i.test(inspectable)) return true;
    // A server an AGENT started is rapitas-owned work even when nothing in its
    // own command line says so. 2026-10-10: a verification agent started a
    // generated project's server as `node dist/index.js` — no "rapitas" anywhere,
    // so this returned false and forceKillAllOnPort refused to reclaim port 3001
    // from it. That survivor held the backend's inherited LISTEN handle and kept a
    // ghost socket alive for 16 hours. A user's own dev server on 3001 is NOT a
    // descendant of an agent shell, so this stays narrow.
    return hasAgentShellAncestor(pid);
  }

  /**
   * Whether `pid` descends from a Claude agent shell (or a non-interactive agent
   * CLI invocation), which makes it rapitas-spawned work regardless of its own
   * command line.
   *
   * @param {number} pid
   * @param {number} maxDepth
   * @returns {boolean}
   */
  function hasAgentShellAncestor(pid, maxDepth = 10) {
    // `--print` / stream-json marks a MACHINE invocation; an interactive session
    // has neither, and must never be treated as a killable ancestor chain.
    const AGENT_SHELL =
      /[\\/]\.claude[\\/]shell-snapshots[\\/]|--print\b|--output-format[= ]stream-json/i;
    let current = pid;
    for (let i = 0; i < maxDepth; i++) {
      const procs = queryWin32Processes(`ProcessId=${current}`);
      if (procs.length === 0) return false;
      const proc = procs[0];
      if (i > 0 && AGENT_SHELL.test(`${proc.CommandLine || ''}`)) return true;
      const parentPid = Number(proc.ParentProcessId);
      if (!Number.isInteger(parentPid) || parentPid <= 0 || parentPid === current) return false;
      current = parentPid;
    }
    return false;
  }

  return { isRapitasOwnedProcess };
}

module.exports = { createProcessIdentity };
