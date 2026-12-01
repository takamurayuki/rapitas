'use strict';
/**
 * stray-helpers
 *
 * Stops leftover helper processes a backend spawned, and orphaned worktree trees.
 */
const { execSync } = require('child_process');
const { findOrphanWorktreeTrees } = require('../orphan-worktree-trees.cjs');
const devOwner = require('../dev-owner.cjs');

/**
 * @param {{own: Function, getBackend: Function, owner?: object}} deps -
 *   dev.js's stop context and live backend / 停止の文脈と現在のバックエンド
 * @returns {object} The sweeps / 掃除関数
 */
function createStrayHelperKillers(deps) {
  const { own, getBackend } = deps;
  const { forceKillPid, killRow, queryWin32Processes } = deps.owner || devOwner;

  /**
   * バックエンドが spawn した補助プロセスのうち、既存スイープ(rapitas 一致の bun /
   * playwright-worker.mjs)が拾えない4種の残骸を掃除する:
   *   1. whisper-daemon.mjs — バックエンド専属の音声デーモン(node)。
   *   2. 親ワーカー死亡後に孤児化した Playwright 管理ブラウザ(ms-playwright を
   *      コマンドラインに含む) — 親チェーンが切れているため既存の taskkill /T
   *      では構造的に到達できない(worktree の vite リークと同型)。
   *   3. smoke/preview が worktree 内で起動した dev サーバーチェーンの残骸
   *      (.worktrees をパスに含み、かつ親プロセスが既に死んでいるもの)。
   *   4. 孤児化した非対話 CLI エージェント呼び出し(claude/codex/gemini を
   *      `--print` / `--output-format stream-json` 付きで起動したもの — 批評・
   *       回顧・intake等の補助AI呼び出しと各フェーズのエージェント実行)。
   *      2026-08-12 実測: バックエンド自己再起動のアイドル判定は AgentExecution
   *      しか見ないため、補助AI呼び出し(claude --print)の実行中に再起動が発火
   *      しうる。旧バックエンドの死後もこの子が生き残り、継承した 3001 の
   *      LISTEN ハンドルを保持してゴースト化した(PID 4344)。対話セッション
   *      (--print なし)は絶対に対象にしない。
   *
   * 重要性: これらは旧バックエンドの子孫として 3001 の LISTEN ハンドルを
   * 継承している可能性があり、1つでも生き残ると「死んだPID名義のゴースト
   * LISTEN」がカーネルに残存して新旧二重LISTENになり、新バックエンドへの
   * 接続が確率的に死側へ吸われる(2026-08-06/07 に2例実測)。バックエンドを
   * 止める/入れ替えるときは、その子孫ツリーを必ず全滅させるのが原則。
   *
   * 安全性: 2/3 は「親が死んでいる」ことを条件にするため、ユーザーが自分の
   * シェルから worktree 内で起動した開発プロセス(親=シェルが生存)は対象外。
   *
   * @returns 強制終了したプロセス数
   */
  function killStrayBackendHelpers() {
    console.log(
      '\nKilling stray backend helper processes (whisper / orphaned browsers / worktree chains)...',
    );
    const killed =
      process.platform === 'win32'
        ? killStrayBackendHelpersWindows()
        : killStrayBackendHelpersPosix();
    if (killed === 0) console.log('  No stray backend helper processes found.');
    return killed;
  }

  /**
   * Kill orphaned process trees that run a task-worktree program
   * (orphan-worktree-trees.cjs). The per-process rule in
   * killStrayBackendHelpersWindows missed trendline task 514's dev stack: its
   * orphaned root had no .worktrees in its command line, and its worktree
   * programs had a live parent. It held :3001 as a ghost socket until it was
   * killed by hand (2026-11-20).
   *
   * @param {Array<object>} [snapshot] - Win32_Process rows, when the caller has them / 取得済みのプロセス一覧
   * @returns {number} Trees killed / 止めた木の数
   */
  function killOrphanWorktreeTrees(snapshot) {
    const backend = getBackend();
    if (process.platform !== 'win32') return 0;
    const all = snapshot || queryWin32Processes('ProcessId > 4');
    const keep = new Set([process.pid]);
    if (backend && backend.pid) keep.add(backend.pid);
    let killed = 0;
    for (const root of findOrphanWorktreeTrees(all, keep)) {
      const row = all.find((p) => Number(p.ProcessId) === root) || { ProcessId: root };
      try {
        killRow(row, { source: 'dev:orphan-worktree-tree', tree: true });
        console.log(`  Killed orphaned worktree process tree PID ${root}`);
        killed++;
      } catch {
        // Already gone, or exited between the snapshot and the kill.
      }
    }
    return killed;
  }

  function killStrayBackendHelpersWindows() {
    // 1回のスナップショットを対象抽出と親生死判定の両方に使う。
    const all = queryWin32Processes('ProcessId > 4');
    const alivePids = new Set(all.map((p) => Number(p.ProcessId)));
    // NOTE: Whole trees first — the per-process rule below misses them (see
    // killOrphanWorktreeTrees).
    let killed = killOrphanWorktreeTrees(all);
    for (const proc of all) {
      const pid = Number(proc.ProcessId);
      if (!Number.isInteger(pid) || pid === process.pid) continue;
      const cmd = `${proc.CommandLine || ''} ${proc.ExecutablePath || ''}`;
      const parentDead = !alivePids.has(Number(proc.ParentProcessId));
      const isWhisper = /whisper-daemon\.mjs/i.test(cmd);
      const isOrphanPlaywrightBrowser = /ms-playwright/i.test(cmd) && parentDead;
      const isOrphanWorktreeHelper = /[\\/]\.worktrees[\\/]/.test(cmd) && parentDead;
      // Class 4: non-interactive CLI agent left orphaned by a backend swap. The
      // --print / stream-json signature distinguishes machine invocations from a
      // user's interactive session, which must NEVER be killed (no --print).
      const isOrphanCliAgent =
        /\b(claude|codex|gemini)(\.exe)?\b/i.test(cmd) &&
        /--print|--output-format[= ]stream-json/i.test(cmd) &&
        parentDead;
      if (!isWhisper && !isOrphanPlaywrightBrowser && !isOrphanWorktreeHelper && !isOrphanCliAgent)
        continue;
      const label = isWhisper
        ? 'whisper-daemon'
        : isOrphanPlaywrightBrowser
          ? 'orphaned playwright browser'
          : isOrphanWorktreeHelper
            ? 'orphaned worktree helper'
            : 'orphaned CLI agent';
      try {
        killRow(proc, own('dev-restart-backend', `stray-helper ${label}`, { tree: true }));
        console.log(`  Killed ${label} PID ${pid}`);
        killed++;
      } catch (err) {
        const msg = err.stderr ? err.stderr.toString() : err.message || '';
        // 既に(先行のツリーkillで)死んでいるケースは正常。
        if (!/not found|見つかりません/i.test(msg)) {
          console.warn(`  Failed to kill ${label} PID ${pid}: ${msg.trim()}`);
        }
      }
    }
    return killed;
  }

  function killStrayBackendHelpersPosix() {
    let stdout = '';
    try {
      stdout = execSync('ps -eo pid,ppid,args', {
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'ignore'],
      });
    } catch (err) {
      console.warn(`  Could not list processes: ${err.message}`);
      return 0;
    }
    const rows = stdout
      .split('\n')
      .slice(1)
      .map((l) => l.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/))
      .filter(Boolean)
      .map((m) => ({ pid: parseInt(m[1], 10), ppid: parseInt(m[2], 10), args: m[3] }));
    const alivePids = new Set(rows.map((r) => r.pid));
    const selectedAt = Date.now();
    let killed = 0;
    for (const r of rows) {
      if (r.pid === process.pid) continue;
      // POSIX では孤児は init(1) に付け替えられる — ppid 1 も「親死亡」扱い。
      const parentDead = r.ppid === 1 || !alivePids.has(r.ppid);
      const isWhisper = /whisper-daemon\.mjs/i.test(r.args);
      const isOrphanPlaywrightBrowser = /ms-playwright/i.test(r.args) && parentDead;
      const isOrphanWorktreeHelper = /[\\/]\.worktrees[\\/]/.test(r.args) && parentDead;
      // Class 4: orphaned non-interactive CLI agent (see Windows variant).
      const isOrphanCliAgent =
        /\b(claude|codex|gemini)\b/i.test(r.args) &&
        /--print|--output-format[= ]stream-json/i.test(r.args) &&
        parentDead;
      if (!isWhisper && !isOrphanPlaywrightBrowser && !isOrphanWorktreeHelper && !isOrphanCliAgent)
        continue;
      try {
        forceKillPid(r.pid, own('dev-restart-backend', 'stray-helper', { selectedAt }));
        console.log(`  Killed stray backend helper PID ${r.pid}`);
        killed++;
      } catch (err) {
        if (!/not found/.test(err.message)) {
          console.warn(`  Failed to kill PID ${r.pid}: ${err.message}`);
        }
      }
    }
    return killed;
  }

  return { killStrayBackendHelpers, killOrphanWorktreeTrees };
}

module.exports = { createStrayHelperKillers };
