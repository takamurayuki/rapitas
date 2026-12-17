#!/usr/bin/env node
/**
 * dependency-fix-plan
 *
 * Pure decision logic for the daily dependency security fix: from audit
 * reports it decides what to bump (same-major only), what to leave to a human
 * issue, whether a PR is needed, and whether the run succeeds.
 * Not responsible for I/O: running audits, bumping, opening PRs and writing the
 * issue belong to the runner (#1974); every input here is an argument.
 *
 * Gate criteria are the audit-gate's own (high+, dev deps included, unexpired
 * exceptions excused) because the plan reuses its `evaluate`.
 */
const crypto = require('node:crypto');
const { parseAudit, evaluate } = require('./audit-gate.cjs');

const {
  parseVersion,
  compareVersions,
  pickSameMajorFix,
  pickJointFix,
} = require('./dependency-fix-version.cjs');

/**
 * Deterministic fingerprint and branch name for a set of bumps.
 *
 * @param {{scope:string, pkg:string, minVersion:string}[]} bumps - Final bumps / 最終の更新対象
 * @returns {{fingerprint:string, branch:string}} Order-independent identity / 順序に依らない識別子
 */
function branchFor(bumps) {
  const lines = bumps.map((b) => `${b.scope}:${b.pkg}@${b.minVersion}`).sort();
  const fingerprint = crypto.createHash('sha1').update(lines.join('\n')).digest('hex');
  return { fingerprint, branch: `deps/security-fix-${fingerprint.slice(0, 12)}` };
}

const keyOf = (f) => `${f.scope}|${f.pkg}|${f.ghsa}`.toUpperCase();

/**
 * Decide scenes A-F from already-parsed findings.
 *
 * @param {{findings:object[], exceptions:object[], now:Date, openPrs?:{headRefName:string}[], residual?:string[]}} input - Inputs; `residual` holds `scope|pkg|ghsa` keys still reported after a trial bump / 入力
 * @returns {{outcome:'success', bumps:object[], issueRows:object[], createPr:boolean, branch:string|null, fingerprint:string|null, closeIssue:boolean}} Plan / 計画
 */
function planDependencyFixes({ findings, exceptions, now, openPrs = [], residual = [] }) {
  const { blocking } = evaluate(findings, exceptions, now);
  const residualSet = new Set(residual.map((k) => k.toUpperCase()));
  // One entry per installed copy: pnpm can report several versions of one advisory.
  const entries = [];
  for (const f of blocking) {
    const versions =
      f.installedVersions && f.installedVersions.length
        ? f.installedVersions
        : [f.installedVersion ?? null];
    for (const v of versions) {
      entries.push({ f, installed: v, fix: pickSameMajorFix(v, f.patchedRange) });
    }
  }
  const groups = new Map();
  for (const e of entries) {
    const k = `${e.f.scope}|${e.f.pkg}`;
    groups.set(k, [...(groups.get(k) ?? []), e]);
  }
  const bumpMap = new Map();
  const issueRows = [];
  for (const list of groups.values()) {
    // One unfixable or still-vulnerable advisory keeps the whole package out of the PR.
    const stuck = list.find((e) => !e.fix.ok);
    const remains = list.some((e) => residualSet.has(keyOf(e.f)));
    if (stuck || remains) {
      for (const e of list) {
        issueRows.push({
          scope: e.f.scope,
          pkg: e.f.pkg,
          ghsa: e.f.ghsa,
          installedVersion: typeof e.installed === 'string' ? e.installed : null,
          fixedVersion: e.fix.ok ? e.fix.minVersion : e.fix.knownFix,
          reason: stuck
            ? e.fix.ok
              ? 'sibling-advisory-not-fixable'
              : e.fix.reason
            : 'still-vulnerable-after-bump',
        });
      }
      continue;
    }
    const byInstalled = new Map();
    for (const e of list)
      byInstalled.set(e.installed, [...(byInstalled.get(e.installed) ?? []), e]);
    const joint = [...byInstalled.entries()].map(([installed, es]) => ({
      installed,
      es,
      min: pickJointFix(installed, [...new Set(list.map((e) => e.f.patchedRange))]),
    }));
    // Each advisory fixable alone is not enough: every installed copy is checked against the
    // ranges of ALL advisories on the package (conservative: a copy may not be affected by all).
    if (joint.some((j) => j.min === null)) {
      for (const e of list) {
        issueRows.push({
          scope: e.f.scope,
          pkg: e.f.pkg,
          ghsa: e.f.ghsa,
          installedVersion: typeof e.installed === 'string' ? e.installed : null,
          fixedVersion: e.fix.minVersion,
          reason: 'no-single-version-fixes-all',
        });
      }
      continue;
    }
    for (const j of joint) {
      const f = j.es[0].f;
      bumpMap.set(`${f.scope}|${f.pkg}|${j.installed}`, {
        scope: f.scope,
        pkg: f.pkg,
        ghsa: j.es.map((e) => e.f.ghsa),
        installedVersion: j.installed,
        minVersion: j.min,
      });
    }
  }
  const bumps = [...bumpMap.values()];
  const { fingerprint, branch } = bumps.length
    ? branchFor(bumps)
    : { fingerprint: null, branch: null };
  const duplicate = branch !== null && openPrs.some((p) => p && p.headRefName === branch);
  return {
    outcome: 'success',
    bumps,
    issueRows,
    createPr: bumps.length > 0 && !duplicate,
    branch,
    fingerprint,
    closeIssue: issueRows.length === 0,
  };
}

/**
 * Parse raw audit text; empty or non-JSON text is a failure, never "clean".
 *
 * @param {string} scope - Package label / パッケージ名
 * @param {'pnpm'|'bun'} format - Tool that wrote it / 出力元
 * @param {unknown} text - Raw output / 生の出力
 * @returns {{ok:true, findings:object[]}|{ok:false, error:string}} Result / 結果
 */
function parseAuditText(scope, format, text) {
  if (typeof text !== 'string' || text.trim() === '') {
    return { ok: false, error: `${scope}: audit output is empty — the audit did not run` };
  }
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    return { ok: false, error: `${scope}: audit output is not JSON` };
  }
  try {
    return { ok: true, findings: parseAudit(scope, format, json) };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

/**
 * Full entry: raw reports to a final plan; any unreadable report fails the run.
 *
 * @param {{reports:{scope:string, format:'pnpm'|'bun', text:string}[], exceptions:object[], now:Date, openPrs?:object[], residual?:string[]}} input - Inputs / 入力
 * @returns {ReturnType<typeof planDependencyFixes>|{outcome:'failure', errors:string[], bumps:[], issueRows:[], createPr:false, branch:null, fingerprint:null, closeIssue:false}} Plan or failure / 計画または失敗
 */
function planFromReports({ reports, exceptions, now, openPrs, residual }) {
  const findings = [];
  const errors = [];
  for (const r of reports ?? []) {
    const p = r
      ? parseAuditText(r.scope, r.format, r.text)
      : { ok: false, error: 'report entry is missing' };
    if (p.ok) findings.push(...p.findings);
    else errors.push(p.error);
  }
  if (errors.length || !reports || reports.length === 0) {
    return {
      outcome: 'failure',
      errors: errors.length ? errors : ['no audit reports were given'],
      bumps: [],
      issueRows: [],
      createPr: false,
      branch: null,
      fingerprint: null,
      closeIssue: false,
    };
  }
  return planDependencyFixes({ findings, exceptions, now, openPrs, residual });
}

module.exports = {
  parseVersion,
  compareVersions,
  pickSameMajorFix,
  branchFor,
  parseAuditText,
  planDependencyFixes,
  planFromReports,
};
