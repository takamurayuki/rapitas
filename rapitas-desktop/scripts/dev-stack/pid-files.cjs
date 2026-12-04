'use strict';
/**
 * pid-files
 *
 * PID files: agent processes and the backend/frontend of a previous dev.js run.
 */
const fs = require('fs');
const path = require('path');
const sharedOwner = require('../dev-owner.cjs');
const portQuery = require('./port-query.cjs');
const vk = require('../../../scripts/process-kill/verified-kill.cjs');
const OWNER_FILE = 'dev.pid';

/**
 * @param {object} deps - own, log, sleepSync, isRapitasOwnedProcess, agentPidDir,
 *   dataDir, backendPidFile, frontendPidFile / 停止の文脈・身元判定・各パス
 * @returns {object} PID file cleanup, write and remove / PID ファイル操作
 */
function createPidFiles(deps) {
  const { own, log, sleepSync, isRapitasOwnedProcess } = deps;
  const { agentPidDir: AGENT_PID_DIR, dataDir: DESKTOP_DATA_DIR } = deps;
  const { backendPidFile: BACKEND_PID_FILE, frontendPidFile: FRONTEND_PID_FILE } = deps;
  const devOwner = deps.owner || sharedOwner;
  const { isProcessRunning } = deps.query || portQuery;
  const stopFs = deps.fs || fs;
  let ownerRecord;

  function withOwnerLock(operation) {
    const lockDir = path.join(DESKTOP_DATA_DIR, OWNER_FILE + '.lock');
    try {
      stopFs.mkdirSync(lockDir);
    } catch (err) {
      throw new Error(OWNER_FILE + ' のロック取得失敗 (' + (err.code || err.message) + ')', {
        cause: err,
      });
    }
    try {
      return operation();
    } finally {
      stopFs.rmdirSync(lockDir);
    }
  }

  /** 明示停止では、実際に存在しないファイルだけを不在として扱う。 */
  function readStopPidFile(name) {
    let body;
    try {
      body = stopFs.readFileSync(path.join(DESKTOP_DATA_DIR, name), 'utf8');
    } catch (err) {
      if (err.code === 'ENOENT') return null;
      throw new Error(name + ' の読み取り失敗 (' + (err.code || err.message) + ')', { cause: err });
    }
    try {
      const info = JSON.parse(body);
      if (!info || Array.isArray(info) || !Number.isSafeInteger(info.pid) || info.pid <= 0) {
        throw new Error('無効な PID 記録');
      }
      return info;
    } catch (err) {
      throw new Error(name + ' の解析失敗 (' + err.message + ')', { cause: err });
    }
  }

  function writeOwnerFile() {
    const pid = process.pid;
    let identity;
    try {
      identity = vk.readIdentitySync(pid);
    } catch (err) {
      log.warn(OWNER_FILE + ' の身元取得失敗 (' + err.message + ')');
    }
    // 身元取得に失敗した起動も記録し、停止側が不在として扱うのを防ぐ。
    const { birth, exe } = identity || {};
    const record = { pid, birth, exe, startedAt: new Date().toISOString() };
    try {
      stopFs.mkdirSync(DESKTOP_DATA_DIR, { recursive: true });
      withOwnerLock(() => {
        stopFs.writeFileSync(path.join(DESKTOP_DATA_DIR, OWNER_FILE), JSON.stringify(record));
        ownerRecord = record;
      });
    } catch (err) {
      throw new Error(OWNER_FILE + ' の書き込み失敗 (' + (err.code || err.message) + ')', {
        cause: err,
      });
    }
  }

  function removeOwnerFileIfMine() {
    if (!ownerRecord) return;
    try {
      withOwnerLock(() => {
        const current = readStopPidFile(OWNER_FILE);
        const { pid, startedAt, birth } = ownerRecord;
        if (current?.pid !== pid || current.startedAt !== startedAt || current.birth !== birth)
          return;
        stopFs.unlinkSync(path.join(DESKTOP_DATA_DIR, OWNER_FILE));
        ownerRecord = undefined;
      });
    } catch (err) {
      log.warn(OWNER_FILE + ' の通常終了処理に失敗 (' + (err.code || err.message) + ')');
    }
  }

  /**
   * .agent-pids/ ディレクトリを走査し、前回クラッシュ時の残存エージェントプロセスをkillする。
   * ポート3001をLISTENしているプロセスは保護（CLAUDE.md制約遵守）。
   */
  function cleanupAgentPidFiles() {
    if (!fs.existsSync(AGENT_PID_DIR)) return;

    const files = fs.readdirSync(AGENT_PID_DIR).filter((f) => f.endsWith('.pid'));
    if (files.length === 0) return;

    console.log(`  Found ${files.length} agent PID file(s), cleaning up...`);

    for (const file of files) {
      const filepath = path.join(AGENT_PID_DIR, file);
      try {
        const content = fs.readFileSync(filepath, 'utf-8');
        const info = JSON.parse(content);
        const pid = info.pid;

        // NOTE: Task 1575 — killed only while the PID is still the recorded
        // process (spawn time or birth in the file); a legacy file without one
        // is removed without killing. 3001 stays protected: the backend may be
        // running from another dev.js.
        const outcome = devOwner.killPidFileProcess(info, {
          source: 'dev:agent-pid-file',
        });
        if (outcome === 'killed')
          console.log(`  Killed zombie agent process PID ${pid} (${info.role})`);
        else if (outcome === 'legacy')
          console.log(`  PID file for ${pid} has no identity — removed without killing.`);
        else if (outcome === 'refused')
          console.log(`  PID ${pid} is no longer the recorded process — skipped.`);

        // PIDファイルを削除（生存有無に関わらず）
        fs.unlinkSync(filepath);
      } catch (err) {
        // 不正なPIDファイルは削除
        console.log(`  Removing invalid PID file: ${file}`);
        try {
          fs.unlinkSync(filepath);
        } catch {}
      }
    }
  }

  /**
   * バックエンドプロセス(シェルラッパーのPID)をファイルに永続化する。
   * @param {number} pid
   */
  function writeBackendPidFile(pid) {
    try {
      fs.mkdirSync(DESKTOP_DATA_DIR, { recursive: true });
      fs.writeFileSync(
        BACKEND_PID_FILE,
        JSON.stringify({
          pid,
          startedAt: new Date().toISOString(),
          ...devOwner.identityFields(pid),
        }),
      );
    } catch {
      // ベストエフォート — 書き込めなくても次回起動時はポートスキャンにフォールバックする
    }
  }

  /**
   * バックエンドPIDファイルを削除する（正常停止時に呼ぶ）。
   */
  function removeBackendPidFile() {
    try {
      fs.unlinkSync(BACKEND_PID_FILE);
    } catch {}
  }

  /**
   * 前回の dev.js 実行が終了ハンドラを通らずに終わった場合（ターミナルを閉じた、
   * クラッシュ、タスクマネージャーからの強制終了など）に残ったバックエンドプロセスを
   * 起動前にクリーンアップする。ポート/netstat ベースのヒューリスティックより先に、
   * 記録済みPIDへの直接的なツリーkillを試みることで、生存プロセスとオーナー不明の
   * ゴーストソケットを確実に区別する。
   */
  function cleanupPreviousBackendPidFile() {
    if (!fs.existsSync(BACKEND_PID_FILE)) return;
    let info;
    try {
      info = JSON.parse(fs.readFileSync(BACKEND_PID_FILE, 'utf-8'));
    } catch {
      removeBackendPidFile();
      return;
    }
    const pid = info && info.pid;
    if (pid && isProcessRunning(pid)) {
      if (isRapitasOwnedProcess(pid)) {
        log.info(
          `Found backend PID file from a previous run (PID ${pid}, still running) — cleaning up...`,
        );
        if (
          devOwner.killPidFileProcess(info, own('dev-port-free', 'previous-backend')) === 'killed'
        ) {
          log.info(`Killed leftover backend PID ${pid}`);
          sleepSync(1000);
        } else {
          log.warn(`Leftover backend PID ${pid} could not be identified — not killed.`);
        }
      } else {
        log.warn(
          `Backend PID file points at PID ${pid}, which no longer looks rapitas-related — leaving it alone.`,
        );
      }
    }
    removeBackendPidFile();
  }

  /**
   * フロントエンドプロセス(pnpmラッパーのPID)をファイルに永続化する。
   * @param {number} pid
   */
  function writeFrontendPidFile(pid) {
    try {
      fs.mkdirSync(DESKTOP_DATA_DIR, { recursive: true });
      fs.writeFileSync(
        FRONTEND_PID_FILE,
        JSON.stringify({
          pid,
          startedAt: new Date().toISOString(),
          ...devOwner.identityFields(pid),
        }),
      );
    } catch {
      // ベストエフォート — 書き込めなくても次回起動時はポートスキャンにフォールバックする
    }
  }

  /**
   * フロントエンドPIDファイルを削除する（正常停止時に呼ぶ）。
   */
  function removeFrontendPidFile() {
    try {
      fs.unlinkSync(FRONTEND_PID_FILE);
    } catch {}
  }

  /**
   * 前回の dev.js 実行が終了ハンドラを通らずに終わった場合に残ったフロントエンド
   * プロセスツリーを起動前にクリーンアップする。cleanupPreviousBackendPidFile と同じ
   * 理由付け: ポート/netstat ベースのヒューリスティックだけでは、ポートに直接bind
   * していないTurbopack/webpackのコンパイラ子プロセスが生き残ったまま次回起動を
   * 待ってしまい、新しいフロントエンドと同じ `.next` ビルドキャッシュを奪い合って
   * 両方ハングする(「画面が読み込み中のまま」の実際の原因)。
   */
  function cleanupPreviousFrontendPidFile() {
    if (!fs.existsSync(FRONTEND_PID_FILE)) return;
    let info;
    try {
      info = JSON.parse(fs.readFileSync(FRONTEND_PID_FILE, 'utf-8'));
    } catch {
      removeFrontendPidFile();
      return;
    }
    const pid = info && info.pid;
    if (pid && isProcessRunning(pid)) {
      if (isRapitasOwnedProcess(pid)) {
        log.info(
          `Found frontend PID file from a previous run (PID ${pid}, still running) — cleaning up...`,
        );
        if (devOwner.killPidFileProcess(info, { source: 'dev:previous-frontend' }) === 'killed') {
          log.info(`Killed leftover frontend PID ${pid}`);
          sleepSync(1000);
        } else {
          log.warn(`Leftover frontend PID ${pid} could not be identified — not killed.`);
        }
      } else {
        log.warn(
          `Frontend PID file points at PID ${pid}, which no longer looks rapitas-related — leaving it alone.`,
        );
      }
    }
    removeFrontendPidFile();
  }

  return {
    readStopPidFile,
    writeOwnerFile,
    removeOwnerFileIfMine,
    cleanupAgentPidFiles,
    writeBackendPidFile,
    removeBackendPidFile,
    cleanupPreviousBackendPidFile,
    writeFrontendPidFile,
    removeFrontendPidFile,
    cleanupPreviousFrontendPidFile,
  };
}

module.exports = { createPidFiles };
