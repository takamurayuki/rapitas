/**
 * process-kill/table/child-process
 *
 * The one place the shared process table looks up `child_process`. Not
 * responsible for what is run; it only resolves spawn / spawnSync / execFile.
 */
'use strict';

// NOTE: Looked up at call time. The backend binds its own `child_process`
// import (bindChildProcess) because bun's mock.module does not reach this
// file's require(); without the binding, backend tests that mock
// child_process would run a real PowerShell snapshot per call.
const realChildProcess = require('child_process');
let boundChildProcess = null;

const pick = (name) => (boundChildProcess && boundChildProcess[name]) || realChildProcess[name];

const childProcess = {
  spawn: (...a) => pick('spawn')(...a),
  spawnSync: (...a) => pick('spawnSync')(...a),
  execFile: (...a) => pick('execFile')(...a),
};

/**
 * Use the caller's `child_process` module for every table read, reader spawn
 * and kill.
 *
 * @param {{spawn?: Function, spawnSync?: Function, execFile?: Function} | null} impl - Module / モジュール
 */
function bindChildProcess(impl) {
  boundChildProcess = impl || null;
}

/**
 * The function a call would run now (bound or real).
 *
 * @param {'spawn' | 'spawnSync' | 'execFile'} name - Function name / 関数名
 * @returns {Function} Implementation / 実体
 */
function currentImpl(name) {
  return pick(name);
}

module.exports = { childProcess, bindChildProcess, currentImpl };
