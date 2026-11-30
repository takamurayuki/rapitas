/**
 * kill-audit
 *
 * Appends one NDJSON line per force-kill decision (rapitas's own kills and
 * kill commands an agent ran) and keeps 14 days of files. Not responsible for
 * deciding or performing kills.
 *
 * One file per writer process (`kill-audit-<YYYYMMDD>-<pid>.ndjson`) so the
 * backend, the agent worker and dev.js never interleave partial lines.
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

/** Retention window; matches the 14-day lookback used to investigate the 2026-11-27 incident. */
const AUDIT_RETENTION_DAYS = 14;
const AUDIT_FILE = /^kill-audit-\d{8}-\d+\.ndjson$/;

/**
 * Directory audit files go to.
 *
 * @param {string} [dataDir] - Explicit data dir (dev.js passes DESKTOP_DATA_DIR) / データディレクトリ
 * @returns {string} Absolute logs directory / ログディレクトリ
 */
function auditDir(dataDir) {
  if (process.env.RAPITAS_KILL_AUDIT_DIR) return process.env.RAPITAS_KILL_AUDIT_DIR;
  const base = dataDir || process.env.RAPITAS_DATA_DIR || path.join(os.homedir(), '.rapitas');
  return path.join(base, 'logs');
}

/**
 * File name for a writer on a given day.
 *
 * @param {number} now - Epoch ms / 現在時刻
 * @param {number} pid - Writer pid / 書き手の PID
 * @returns {string} File name / ファイル名
 */
function auditFileName(now, pid) {
  const d = new Date(now);
  const ymd = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
  return `kill-audit-${ymd}-${pid}.ndjson`;
}

/**
 * Delete audit files older than the retention window. ENOENT is ignored: two
 * processes prune the same directory.
 *
 * @param {string} dir - Logs directory / ログディレクトリ
 * @param {number} now - Epoch ms / 現在時刻
 * @returns {number} Files removed / 削除した数
 */
function pruneOldAudits(dir, now) {
  let removed = 0;
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return 0;
  }
  const cutoff = now - AUDIT_RETENTION_DAYS * 86_400_000;
  for (const name of names) {
    if (!AUDIT_FILE.test(name)) continue;
    const file = path.join(dir, name);
    try {
      if (fs.statSync(file).mtimeMs < cutoff) {
        fs.unlinkSync(file);
        removed++;
      }
    } catch (e) {
      if (!e || e.code !== 'ENOENT') continue;
    }
  }
  return removed;
}

const SECRET_PATTERNS = [
  [
    /(--?(?:api[-_]?key|token|access[-_]?token|password|passwd|secret)(?:=|\s+))("[^"]*"|'[^']*'|\S+)/gi,
    '$1***',
  ],
  [/(\bBearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1***'],
  [/\bsk-[A-Za-z0-9_-]{6,}/g, 'sk-***'],
  // Quoted values too: `password='x'` used to keep x (task 1575, R4).
  [
    /(\b(?:password|passwd|pwd|token|secret|api[_-]?key)\s*[=:]\s*)("[^"]*"|'[^']*'|[^\s&'"]+)/gi,
    '$1***',
  ],
];

/**
 * Mask values that look like secrets so a full command can be logged.
 *
 * @param {string} text - Command text / コマンド全文
 * @returns {string} Masked text / 伏せ字にした文字列
 */
function redactSecrets(text) {
  let out = String(text ?? '');
  for (const [re, rep] of SECRET_PATTERNS) out = out.replace(re, rep);
  return out;
}

const prunedDirs = new Set();

/**
 * Append one audit entry. Never throws: auditing must not break a kill path.
 *
 * @param {object} entry - Audit entry / 監査の1行
 * @param {{dataDir?: string, now?: number}} [opts] - Destination / 出力先
 * @returns {string | null} File written, or null on failure / 書いたファイル
 */
function appendKillAudit(entry, opts = {}) {
  const now = opts.now ?? Date.now();
  try {
    const dir = auditDir(opts.dataDir);
    fs.mkdirSync(dir, { recursive: true });
    if (!prunedDirs.has(dir)) {
      prunedDirs.add(dir);
      pruneOldAudits(dir, now);
    }
    const file = path.join(dir, auditFileName(now, process.pid));
    const line = { ...entry, command: redactSecrets(entry.command) };
    fs.appendFileSync(file, `${JSON.stringify(line)}\n`, 'utf8');
    return file;
  } catch {
    return null;
  }
}

module.exports = {
  AUDIT_RETENTION_DAYS,
  auditDir,
  auditFileName,
  pruneOldAudits,
  redactSecrets,
  appendKillAudit,
};
