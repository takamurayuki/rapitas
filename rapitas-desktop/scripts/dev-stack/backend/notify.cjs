'use strict';
/**
 * backend/notify
 *
 * Tells the operator the backend is down (console and OS balloon) and checks
 * that a restarted backend answers. It never restarts anything itself.
 */
const childProcess = require('child_process');

/**
 * @param {object} deps - state, getCrashCount, spawn?, fetch? /
 *   共有状態・クラッシュ回数・テスト用の差し替え
 * @returns {object} showBalloon, notifyBackendDown, verifyBackendListening / 通知と応答確認
 */
function createNotify(deps) {
  const { state, getCrashCount } = deps;
  const spawn = deps.spawn || childProcess.spawn;
  const doFetch = deps.fetch || ((url, options) => fetch(url, options));

  /**
   * 再起動を試みた後、バックエンドが実際に応答しているか確かめる。
   *
   * `startBackend` はプロセスを起こすだけで、起動できたことは保証しない。起動時に
   * 例外を投げればプロセスは死に、exit ハンドラが再び拾う——が、プロセスが残ったまま
   * 待ち受けないケースは誰も拾わない。ここで一度だけ確かめて、駄目なら黙らずに言う。
   */
  async function verifyBackendListening() {
    try {
      const res = await doFetch(`http://127.0.0.1:${state.actualBackendPort}/health`, {
        signal: AbortSignal.timeout(5000),
      });
      if (res.ok) return;
    } catch {
      // 応答なし = 下記へ
    }
    console.error(
      `\n❌ Backend was restarted but is not answering on port ${state.actualBackendPort}.`,
    );
    console.error(`  Every UI screen will sit loading until this is resolved.`);
    notifyBackendDown(getCrashCount());
  }

  /**
   * バックエンドが自動回復を諦めたことを、コンソール以外にも届ける。
   *
   * 2026-08-27 の停止は、まさにコンソールにしか出ない（実際には出てすらいなかった）
   * ことが問題だった。dev.js のログを常時見ている人はいない。OSの通知に出せば、
   * 画面が読み込み中のまま放置される前に気づける。
   *
   * 失敗しても無視する（通知の失敗で開発サーバーを止めない）。
   * @param {number} crashes - ウィンドウ内のクラッシュ回数
   */
  function notifyBackendDown(crashes) {
    showBalloon(
      'rapitas: バックエンドが停止しました',
      `${crashes}回連続でクラッシュし自動回復を停止。手動で再起動してください。`,
    );
  }

  /**
   * Best-effort Windows balloon notification; a no-op elsewhere.
   *
   * @param {string} title - Balloon title / 通知タイトル
   * @param {string} body - Balloon text / 通知本文
   */
  function showBalloon(title, body) {
    try {
      // PowerShell のバルーン通知。Windows 以外では何も起きない。
      const ps = [
        '[reflection.assembly]::LoadWithPartialName("System.Windows.Forms") | Out-Null;',
        '$n = New-Object System.Windows.Forms.NotifyIcon;',
        '$n.Icon = [System.Drawing.SystemIcons]::Error;',
        '$n.BalloonTipTitle = "' + title + '";',
        '$n.BalloonTipText = "' + body + '";',
        '$n.Visible = $true; $n.ShowBalloonTip(20000); Start-Sleep -Seconds 6; $n.Dispose();',
      ].join(' ');
      spawn('powershell', ['-NoProfile', '-WindowStyle', 'Hidden', '-Command', ps], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      }).unref();
    } catch {
      // 通知は best-effort。
    }
  }

  return { showBalloon, notifyBackendDown, verifyBackendListening };
}

module.exports = { createNotify };
