'use strict';
/**
 * stray-bun
 *
 * Stops leftover rapitas bun processes and Playwright workers.
 */
const { execSync } = require('child_process');
const devOwner = require('../dev-owner.cjs');

/**
 * @param {{own: Function, owner?: object}} deps - dev.js's stop context / 停止の文脈
 * @returns {object} The sweeps / 掃除関数
 */
function createStrayBunKillers(deps) {
  const { own } = deps;
  const { forceKillPid, killRow, queryWin32Processes } = deps.owner || devOwner;

  /**
   * 残留 bun プロセスを安全に kill する。
   *
   * 必要性: dev サーバの異常終了や Tauri restart で bun.exe が orphan として残ると、
   * `generated/prisma-sqlite/query_engine-windows.dll.node` を握ったままになり、
   * 次回の `prisma generate` が EPERM (rename failed) で落ちる。
   *
   * 安全策:
   *   - 全 bun を無差別に kill しない。**rapitas-* ディレクトリ配下のものだけ** に絞る。
   *   - Windows: Get-CimInstance (Win32_Process) で CommandLine + ExecutablePath を取得し "rapitas" を含むものだけ kill。
   *   - macOS/Linux: ps -eo pid,args | grep -i rapitas で同等処理。
   *   - kill 後に 500ms 待機して OS のファイルハンドル解放を確実にする。
   *
   * @returns 強制終了したプロセス数
   */
  function killStrayBunProcesses() {
    console.log('\nKilling stray bun processes (rapitas-scoped)...');
    const killed = process.platform === 'win32' ? killStrayBunWindows() : killStrayBunPosix();
    if (killed > 0) {
      // OS がファイルロックを解放するまで少し待つ。これがないと直後の
      // prisma generate で EPERM が発生する。
      const waitMs = 700;
      console.log(`  Waiting ${waitMs}ms for OS to release file handles...`);
      const until = Date.now() + waitMs;
      // 同期 sleep（スクリプトの直列性を維持）
      while (Date.now() < until) {
        // busy wait: 短時間なので問題なし
      }
    }
    return killed;
  }

  function killStrayBunWindows() {
    const procs = queryWin32Processes("Name='bun.exe'");
    let killed = 0;
    for (const proc of procs) {
      const pid = Number(proc.ProcessId);
      if (!Number.isInteger(pid)) continue;
      // rapitas-backend / rapitas-desktop / rapitas-frontend いずれかを含むもののみ対象。
      // CommandLine が取れない場合は ExecutablePath で代替判定する。
      const inspectable = `${proc.CommandLine || ''} ${proc.ExecutablePath || ''}`;
      if (!/rapitas[-_/\\]/i.test(inspectable)) continue;
      try {
        killRow(proc, own('dev-restart-backend', 'stray-bun', { tree: true }));
        console.log(`  Killed bun PID ${pid} (rapitas-related)`);
        killed++;
      } catch (err) {
        // 既に死んでいるケース等は無視
        const msg = err.stderr ? err.stderr.toString() : err.message || '';
        if (!/not found|見つかりません/i.test(msg)) {
          console.warn(`  Failed to kill PID ${pid}: ${msg.trim()}`);
        }
      }
    }
    if (killed === 0) console.log('  No stray bun processes found.');
    return killed;
  }

  function killStrayBunPosix() {
    let stdout = '';
    try {
      stdout = execSync('ps -eo pid,args', {
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'ignore'],
      });
    } catch (err) {
      console.warn(`  Could not list processes: ${err.message}`);
      return 0;
    }
    const selectedAt = Date.now();
    const targets = stdout
      .split('\n')
      .filter((l) => /\bbun\b/.test(l) && /rapitas[-_/\\]/i.test(l));
    let killed = 0;
    for (const line of targets) {
      const m = line.trim().match(/^(\d+)\s+/);
      if (!m) continue;
      const pid = parseInt(m[1], 10);
      try {
        forceKillPid(pid, own('dev-restart-backend', 'stray-bun', { selectedAt }));
        console.log(`  Killed bun PID ${pid} (rapitas-related)`);
        killed++;
      } catch (err) {
        if (!/not found/.test(err.message)) {
          console.warn(`  Failed to kill PID ${pid}: ${err.message}`);
        }
      }
    }
    if (killed === 0) console.log('  No stray bun processes found.');
    return killed;
  }

  /**
   * 残留 playwright-worker.mjs プロセス（+ その配下のブラウザ）を安全に kill する。
   *
   * 必要性: プレビュー機能はBunからPlaywrightのCDPハンドシェイクが完了しない
   * 問題を回避するため、実ブラウザ操作を node で spawn する
   * playwright-worker.mjs の子プロセスに切り出している(services/agents/
   * verification/runtime-smoke/playwright-worker.mjs)。バックエンドの
   * gracefulShutdown はプレビューセッションを閉じてからこのワーカーを終了する
   * ようになったが、クラッシュ終了や強制kill時はそのフックを経由しないため
   * ワーカー(と配下のヘッドレスブラウザ)が孤児化しうる。restartBackend の
   * たびにこれを一掃し、再起動後に古いワーカー/ブラウザへ迷い込む余地を無くす。
   *
   * "playwright-worker.mjs" というコマンドライン文字列は他のどのrapitas
   * プロセス(frontend/backend/dev.js自身)にも現れないため、frontend/backendを
   * 誤って巻き込む心配がない、極めて狭い一致条件。
   *
   * @returns 強制終了したプロセス数
   */
  function killStrayPlaywrightWorkers() {
    console.log('\nKilling stray playwright-worker processes...');
    const killed =
      process.platform === 'win32'
        ? killStrayPlaywrightWorkersWindows()
        : killStrayPlaywrightWorkersPosix();
    if (killed === 0) console.log('  No stray playwright-worker processes found.');
    return killed;
  }

  function killStrayPlaywrightWorkersWindows() {
    const procs = queryWin32Processes("Name='node.exe'");
    let killed = 0;
    for (const proc of procs) {
      const pid = Number(proc.ProcessId);
      if (!Number.isInteger(pid)) continue;
      const inspectable = `${proc.CommandLine || ''} ${proc.ExecutablePath || ''}`;
      if (!/playwright-worker\.mjs/i.test(inspectable)) continue;
      try {
        killRow(proc, { source: 'dev:stray-playwright', tree: true });
        console.log(`  Killed playwright-worker PID ${pid}`);
        killed++;
      } catch (err) {
        const msg = err.stderr ? err.stderr.toString() : err.message || '';
        if (!/not found|見つかりません/i.test(msg)) {
          console.warn(`  Failed to kill PID ${pid}: ${msg.trim()}`);
        }
      }
    }
    return killed;
  }

  function killStrayPlaywrightWorkersPosix() {
    let stdout = '';
    try {
      stdout = execSync('ps -eo pid,args', {
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'ignore'],
      });
    } catch (err) {
      console.warn(`  Could not list processes: ${err.message}`);
      return 0;
    }
    const selectedAt = Date.now();
    const targets = stdout.split('\n').filter((l) => /playwright-worker\.mjs/i.test(l));
    let killed = 0;
    for (const line of targets) {
      const m = line.trim().match(/^(\d+)\s+/);
      if (!m) continue;
      const pid = parseInt(m[1], 10);
      try {
        forceKillPid(pid, { source: 'dev:stray-playwright', selectedAt });
        console.log(`  Killed playwright-worker PID ${pid}`);
        killed++;
      } catch (err) {
        if (!/not found/.test(err.message)) {
          console.warn(`  Failed to kill PID ${pid}: ${err.message}`);
        }
      }
    }
    return killed;
  }

  return { killStrayBunProcesses, killStrayPlaywrightWorkers };
}

module.exports = { createStrayBunKillers };
