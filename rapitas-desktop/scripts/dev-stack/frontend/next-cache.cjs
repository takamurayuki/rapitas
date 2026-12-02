'use strict';
/**
 * frontend/next-cache
 *
 * Decides whether the frontend's .next cache is stale against git HEAD and
 * clears it when it is. Starting and stopping the frontend belongs to
 * process.cjs.
 */
const path = require('path');
const sharedFs = require('fs');
const childProcess = require('child_process');

/**
 * @param {object} deps - repoRoot, frontendDir, dataDir, and the test-only
 *   overrides env, execSync, fs / リポジトリ・画面・データの場所とテスト用の差し替え
 * @returns {object} maybeClearStaleNextCache, frontendNextCacheIsStale /
 *   .next の掃除と陳腐化判定
 */
function createNextCache(deps) {
  const { repoRoot, frontendDir, dataDir } = deps;
  const env = deps.env || process.env;
  const execSync = deps.execSync || childProcess.execSync;
  const fs = deps.fs || sharedFs;
  // .next-build-ref: 最後に .next をビルドした git HEAD を記録するマーカー。
  // .next 自体ではなく gitignore 済みの .data 配下に置くことで、.next を削除しても残り、
  // 次回起動時の「HEAD が変わったか」の比較対象になる(PRISMA_PREPARE_STAMP と同じ方式)。
  const NEXT_BUILD_REF_FILE = path.join(dataDir, '.next-build-ref');

  /**
   * フロントエンドの .next ビルド基準(NEXT_BUILD_REF_FILE)が現在の git HEAD から
   * 乖離しているかを返す。判定不能時は false(誤リサイクルしない安全側)。
   *
   * @returns {boolean} 乖離していれば true / キャッシュが陳腐化していれば true
   */
  function frontendNextCacheIsStale() {
    try {
      const head = execSync('git rev-parse HEAD', {
        cwd: repoRoot,
        encoding: 'utf8',
      }).trim();
      if (!head) return false;
      const lastRef = fs.readFileSync(NEXT_BUILD_REF_FILE, 'utf8').trim();
      return Boolean(lastRef) && lastRef !== head;
    } catch {
      return false;
    }
  }

  /**
   * 起動時に古い .next キャッシュを必要な場合だけ削除する。
   *
   * NOTE: .next キャッシュは git のブランチ切替/マージ/pull/rebase で大量ファイルが一括変更
   * されると新しいツリーと不整合になり、肥大ヒープ上の再コンパイルが GC スラッシングを起こして
   * CPU を恒常的に張り付かせる(memory: stale .next cache CPU peg)。手動復旧手順「.next 削除→
   * 再起動」を自動化する: git HEAD が前回ビルドから変化していたら .next と node_modules/.cache
   * を削除する。HEAD 不変(=通常のファイル編集や HMR では HEAD は動かない)なら消さないので、
   * 通常の再起動は従来どおり高速。RAPITAS_NEXT_AUTOCLEAN=0 で無効化できる。
   *
   * @param {boolean} force HEAD 比較を省略して無条件に削除する(CPU スピン検知時 —
   *   HEAD が動いていなくてもキャッシュ破損の実績があるため) / 強制削除フラグ
   */
  function maybeClearStaleNextCache(force = false) {
    if (!force && (env.RAPITAS_NEXT_AUTOCLEAN === '0' || env.RAPITAS_NEXT_AUTOCLEAN === 'false')) {
      return;
    }

    let head = '';
    try {
      head = execSync('git rev-parse HEAD', {
        cwd: repoRoot,
        encoding: 'utf8',
      }).trim();
    } catch {
      // git が使えない(非 git/CI 環境など) → fail-open。誤って毎回 .next を消さない。
      // ただし force(スピン確定)時は git 有無に関係なく削除に進む。
      if (!force) return;
    }
    if (!head && !force) return;

    const writeRef = () => {
      if (!head) return; // 基準が取れない時はマーカーを触らない
      try {
        fs.mkdirSync(dataDir, { recursive: true });
        fs.writeFileSync(NEXT_BUILD_REF_FILE, head);
      } catch {
        /* マーカー書き込み失敗は致命的でない(次回また比較し直すだけ) */
      }
    };

    const nextDir = path.join(frontendDir, '.next');
    // .next が無ければ消すものは無い。基準 ref だけ記録しておく。
    if (!fs.existsSync(nextDir)) {
      writeRef();
      return;
    }

    let lastRef = '';
    try {
      lastRef = fs.readFileSync(NEXT_BUILD_REF_FILE, 'utf8').trim();
    } catch {
      /* マーカー無し → 初回扱いで下のクリアに進む(安全側) */
    }

    // HEAD が前回ビルドと一致 → キャッシュは整合。消さずに高速起動。
    if (!force && lastRef && lastRef === head) return;

    console.log(
      force
        ? '🧹 Force-clearing .next cache (frontend CPU spin detected)...'
        : `🧹 git HEAD changed since last frontend build (${lastRef.slice(0, 7) || 'none'} → ${head.slice(0, 7)}); clearing stale .next cache to prevent CPU spin...`,
    );
    try {
      fs.rmSync(nextDir, { recursive: true, force: true });
    } catch (err) {
      console.log(
        `   ⚠️  Failed to remove .next (${err.message}); continuing — next dev will rebuild.`,
      );
    }
    // node_modules/.cache も合わせて削除(stale .next cache CPU peg の復旧手順と同じ)。
    try {
      fs.rmSync(path.join(frontendDir, 'node_modules', '.cache'), {
        recursive: true,
        force: true,
      });
    } catch {
      /* 無ければ無視 */
    }
    writeRef();
  }

  return { maybeClearStaleNextCache, frontendNextCacheIsStale };
}

module.exports = { createNextCache };
