/** 開発ランチャーの身元記録と PID ファイル停止結果の分類。 */
'use strict';

const vk = require('../../scripts/process-kill/verified-kill.cjs');

/** 起動直後に、子プロセスのハンドルが保持されている間に身元を記録する。 */
function recordSpawnIdentitySync(child, read = vk.readIdentitySync) {
  return vk.recordSpawnIdentitySync(child, read);
}

/** 起動時に記録した子プロセスの身元を PID ファイルへ引き継ぐ。 */
function identityFields(pid) {
  const id = vk.spawnIdentity(pid);
  return id ? { birth: id.birth, exe: id.exe } : {};
}

/** 起動時に一度だけ、自分の身元からサーバーの監視用トークンを作る。 */
function resolveOwnerToken(read = vk.readIdentitySync) {
  try {
    const me = read(process.pid);
    if (me && me.birth && me.exe)
      return vk.formatOwnerToken({ pid: process.pid, birth: me.birth, exe: me.exe });
  } catch {}
  console.warn('  Could not read this dev.js identity; servers will not watch their owner.');
  return null;
}

const validBirth = (birth) => typeof birth === 'string' && /^\d+$/.test(birth);

/** 起動時刻だけを持つ旧形式は、停止に使える身元として扱わない。 */
function pidFileIdentity(info) {
  if (!info || !Number.isInteger(info.pid) || !validBirth(info.birth) || !info.exe) return null;
  return { pid: info.pid, birth: info.birth, exe: info.exe };
}

function dispositionOf(result, why, birth) {
  if (result === 'killed' || result === 'gone') return 'settled';
  if (
    (result === 'refused' || result === 'unresolved') &&
    (why === 'identity-changed' ||
      why === 'exe-mismatch' ||
      (why === 'birth-mismatch' && validBirth(birth)))
  ) {
    return 'protected';
  }
  return 'failed';
}

/** 全対象の結果を保持し、既存 API 用にルートの結果も返す。 */
function summarizePidFileKill(pid, report) {
  const targets = report.targets.map(({ spec, pid, result, why = null, birth }) => ({
    spec,
    pid,
    result: result ?? 'refused',
    why,
    disposition: dispositionOf(result, why, birth),
  }));
  const root = targets.find((target) => target.pid === pid && target.spec === 'pid-file');
  if (!root) {
    targets.push({
      spec: 'pid-file',
      pid,
      result: 'refused',
      why: 'missing-root-result',
      disposition: 'failed',
    });
  }
  const result = root ? (root.result === 'pending' ? 'refused' : root.result) : 'gone';
  return { result, failed: targets.some((target) => target.disposition === 'failed'), targets };
}

module.exports = {
  recordSpawnIdentitySync,
  identityFields,
  resolveOwnerToken,
  pidFileIdentity,
  summarizePidFileKill,
};
