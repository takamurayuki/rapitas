/**
 * process-kill/table/reader-enablement
 *
 * Decides whether a read may use the persistent PowerShell reader: all reads in
 * the backend, and only identity reads in a bun test process whose
 * `child_process` is not mocked. Not responsible for running the reader
 * (persistent-reader.cjs).
 */
'use strict';

const { currentImpl } = require('./child-process.cjs');

let explicitEnabled = null;
let enabledByDefault = false;
let identityAllowance = null;

/** Turn the reader on for this process (backend only; see child-process-binding.ts). */
function enableByDefault() {
  enabledByDefault = true;
}

/** @param {boolean | null} value - Force on/off (tests, measurement); null = default / 上書き */
function setPersistentReaderEnabled(value) {
  explicitEnabled = value === null ? null : Boolean(value);
}

/**
 * Off unless the backend enabled it, on Windows, outside NODE_ENV=test; so mocked
 * tests and node scripts (dev.js, run-checked) keep the one-shot path.
 *
 * @returns {boolean} Whether reads go through the reader / 有効なら true
 */
function isPersistentReaderEnabled() {
  if (explicitEnabled !== null) return explicitEnabled;
  return enabledByDefault && process.platform === 'win32' && process.env.NODE_ENV !== 'test';
}

/**
 * Let identity reads use the reader while `spawn` and `execFile` are the ones
 * given here (test preload).
 *
 * @param {{spawn: Function, execFile: Function}} impl - The real functions / 実物の関数
 * @param {{platform?: string}} [opts] - Platform override (tests) / プラットフォーム
 */
function allowIdentityReader(impl, { platform = process.platform } = {}) {
  // NOTE: Copies the functions, not the module: mock.module rewrites the module
  // namespace in place, and a mocked function must not compare equal to itself.
  identityAllowance = { spawn: impl.spawn, execFile: impl.execFile, platform };
}

/**
 * Like {@link isPersistentReaderEnabled}, for spawn identity reads only. A mock,
 * a spy or a fake binding of either function keeps the one-shot path.
 *
 * @returns {boolean} Whether identity reads go through the reader / 有効なら true
 */
function isIdentityReaderEnabled() {
  if (explicitEnabled !== null) return explicitEnabled;
  if (isPersistentReaderEnabled()) return true;
  if (!identityAllowance || !enabledByDefault || identityAllowance.platform !== 'win32')
    return false;
  return (
    currentImpl('spawn') === identityAllowance.spawn &&
    currentImpl('execFile') === identityAllowance.execFile
  );
}

/** Forget the override, the default and the identity allowance (tests). */
function resetEnablement() {
  explicitEnabled = null;
  enabledByDefault = false;
  identityAllowance = null;
}

module.exports = {
  enableByDefault,
  setPersistentReaderEnabled,
  isPersistentReaderEnabled,
  allowIdentityReader,
  isIdentityReaderEnabled,
  resetEnablement,
};
