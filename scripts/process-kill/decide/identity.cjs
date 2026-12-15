/**
 * process-kill/decide/identity
 *
 * Compares process identities: executable name, birth time and command line.
 * It does not decide what is protected.
 */
'use strict';

const path = require('path');

/** Births within 1 s match: Process.StartTime and CIM CreationDate round differently. */
const BIRTH_TOLERANCE_TICKS = 10_000_000n;

/**
 * Normalise an executable name for comparison (basename, lower case, no .exe).
 *
 * @param {string} exe - Name or path / 名前またはパス
 * @returns {string} Normalised name / 正規化した名前
 */
function normExe(exe) {
  const base = path.win32.basename(path.posix.basename(String(exe || ''))).toLowerCase();
  return base.endsWith('.exe') ? base.slice(0, -4) : base;
}

/**
 * Why a recorded identity does not match the current row, or null when it does.
 *
 * @param {object} id - Recorded identity / 記録した身元
 * @param {object} row - Current table row / 現在の行
 * @returns {string | null} Mismatch reason / 不一致の理由
 */
function identityMismatch(id, row, strictBirth = false) {
  if (!/^\d+$/.test(id.birth || '')) return 'no-identity';
  if (strictBirth ? id.birth !== row.birth : !birthsMatch(id.birth, row.birth))
    return 'birth-mismatch';
  if (!normExe(id.exe) || !normExe(row.exe)) return 'missing-exe';
  if (normExe(id.exe) !== normExe(row.exe)) return 'exe-mismatch';
  if (id.cmd && id.cmd !== row.cmd) return 'cmd-mismatch';
  return null;
}

/**
 * Whether two births (UTC ticks) are the same process start, within 1 s.
 *
 * @param {string} a - Birth / 起動時刻
 * @param {string} b - Birth / 起動時刻
 * @returns {boolean} True when within the tolerance / 1 秒以内なら true
 */
function birthsMatch(a, b) {
  if (!/^\d+$/.test(String(a || '')) || !/^\d+$/.test(String(b || ''))) return false;
  const d = BigInt(a) - BigInt(b);
  return (d < 0n ? -d : d) <= BIRTH_TOLERANCE_TICKS;
}

/**
 * Whether `child` started no earlier than `parent`; false when either birth is unknown.
 *
 * @param {object} child - Child row / 子の行
 * @param {object} parent - Parent row / 親の行
 * @returns {boolean} True when the birth order is confirmed / 起動順を確認できれば true
 */
function bornNotBefore(child, parent) {
  if (!/^\d+$/.test(child.birth) || !/^\d+$/.test(parent.birth)) return false;
  return BigInt(child.birth) >= BigInt(parent.birth);
}

module.exports = { BIRTH_TOLERANCE_TICKS, normExe, identityMismatch, birthsMatch, bornNotBefore };
