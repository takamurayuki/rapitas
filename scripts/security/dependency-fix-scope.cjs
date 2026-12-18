/**
 * dependency-fix-scope
 *
 * Where the daily dependency fix may write and what a trial bump may move: the file
 * allow-list, and a pure check that only the bumped packages changed inside the
 * allowed files (#1974). Not responsible for running git or the package managers; the
 * runner hands it the before/after file texts.
 */
'use strict';

const path = require('node:path');
const { parseVersion, compareVersions, bucketOf } = require('./dependency-fix-version.cjs');

const ROOT = path.join(__dirname, '..', '..');
const SCOPES = [
  { scope: 'frontend', dir: 'rapitas-frontend', tool: 'pnpm' },
  { scope: 'desktop', dir: 'rapitas-desktop', tool: 'pnpm' },
  { scope: 'backend', dir: 'rapitas-backend', tool: 'bun' },
];
// Decision (3): per package, its manifest, its lockfile and (pnpm only) its workspace file.
// Nothing at the repository root and no backend workspace file.
const ALLOWED_PATHS = new Set(
  SCOPES.flatMap(({ dir, tool }) =>
    tool === 'pnpm'
      ? [`${dir}/package.json`, `${dir}/pnpm-lock.yaml`, `${dir}/pnpm-workspace.yaml`]
      : [`${dir}/package.json`, `${dir}/bun.lock`],
  ),
);
const MANIFEST_SECTIONS = [
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'peerDependencies',
  'overrides',
];
const nameOfKey = (key) => /^(@?[^@]+)/.exec(key)[1];

/** `name -> Set(versions)` from a lockfile text; null for a file kind that is not checked. */
function lockVersions(file, text) {
  const map = new Map();
  const add = (name, version) => map.set(name, (map.get(name) ?? new Set()).add(version));
  if (file.endsWith('pnpm-lock.yaml')) {
    // `packages:` keys look like `  '@scope/name@1.2.3':` or `  name@1.2.3(peer@2):`.
    const key = /^ {2}'?((?:@[^/@\s']+\/)?[^@\s'/]+)@(\d[^'(:\s]*)[^:]*'?:\s*$/;
    for (const line of text.split(/\r?\n/)) {
      const m = key.exec(line);
      if (m) add(m[1], m[2]);
    }
    return map;
  }
  if (file.endsWith('bun.lock')) {
    for (const m of text.matchAll(/\["((?:@[^/"@]+\/)?[^"@/]+)@(\d[^"]*)"/g)) add(m[1], m[2]);
    return map;
  }
  return null;
}

/** Names whose spec changed in the dependency sections of two package.json texts. */
function manifestChanges(before, after) {
  const flat = (text) => {
    const json = JSON.parse(text || '{}');
    const sections = { ...json, 'pnpm.overrides': json.pnpm?.overrides };
    const out = {};
    for (const section of [...MANIFEST_SECTIONS, 'pnpm.overrides']) {
      for (const [name, spec] of Object.entries(sections[section] ?? {})) {
        out[`${section}|${name}`] = JSON.stringify(spec);
      }
    }
    return out;
  };
  const x = flat(before);
  const y = flat(after);
  const names = new Set();
  for (const k of new Set([...Object.keys(x), ...Object.keys(y)])) {
    if (x[k] !== y[k]) names.add(k.slice(k.indexOf('|') + 1));
  }
  return [...names];
}

/** Split a workspace file into its top-level blocks (`overrides:` and so on). */
function topBlocks(text) {
  const blocks = new Map([['', []]]);
  let current = '';
  for (const line of text.split(/\r?\n/)) {
    const m = /^([A-Za-z]\w*):/.exec(line);
    if (m) {
      current = m[1];
      blocks.set(current, []);
    }
    blocks.get(current).push(line);
  }
  return blocks;
}

function overrideRows(lines) {
  const rows = new Map();
  for (const line of lines.slice(1)) {
    const m = /^\s+['"]?([^'":]+?)['"]?:\s*(.+?)\s*$/.exec(line);
    if (m) rows.set(m[1], m[2]);
  }
  return rows;
}

/**
 * Workspace file rule (decision 4): only rows that already exist in `overrides` may change,
 * and only for a bumped package; `minimumReleaseAgeExclude` and everything else stay as is.
 */
function workspaceChanges(before, after, allowed) {
  const a = topBlocks(before);
  const b = topBlocks(after);
  const out = [];
  for (const key of new Set([...a.keys(), ...b.keys()])) {
    const x = a.get(key) ?? [];
    const y = b.get(key) ?? [];
    if (x.join('\n').trimEnd() === y.join('\n').trimEnd()) continue;
    if (key !== 'overrides') {
      out.push(key || 'pnpm-workspace.yaml');
      continue;
    }
    const rx = overrideRows(x);
    const ry = overrideRows(y);
    for (const k of new Set([...rx.keys(), ...ry.keys()])) {
      if (rx.get(k) === ry.get(k)) continue;
      // A new or removed row is not "raising an existing row".
      if (!rx.has(k) || !ry.has(k) || !allowed.has(nameOfKey(k))) out.push(nameOfKey(k));
    }
  }
  return out;
}

/**
 * Names that changed although they are not one of the bumped packages.
 *
 * @param {{file:string, before:string, after:string, allowed:Set<string>}} p - One file's texts and the bumped names / 1ファイルの前後と更新対象名
 * @returns {string[]} Offending names; unreadable input yields the file path itself / 対象外の変更名
 */
function unrelatedChanges({ file, before, after, allowed }) {
  try {
    if (file.endsWith('package.json')) {
      return manifestChanges(before, after).filter((n) => !allowed.has(n));
    }
    if (file.endsWith('pnpm-workspace.yaml')) return workspaceChanges(before, after, allowed);
    const old = lockVersions(file, before);
    const now = lockVersions(file, after);
    if (old === null) return [file];
    const out = [];
    for (const [name, versions] of old) {
      if (allowed.has(name)) continue;
      for (const v of versions) if (!now.get(name)?.has(v)) out.push(name);
    }
    // A second copy of an existing package is an upgrade of one dependent; a name that was
    // not there before is a new dependency of the bumped version and is allowed.
    for (const [name, versions] of now) {
      if (allowed.has(name) || !old.has(name)) continue;
      for (const v of versions) if (!old.get(name).has(v)) out.push(name);
    }
    return [...new Set(out)];
  } catch {
    return [file]; // unreadable content cannot be confirmed as limited to the target
  }
}

/**
 * Raise an existing `overrides` row of the bumped package to its new floor, so the
 * workspace file, package.json and the lockfile stay consistent (decision 4).
 * Never adds a row.
 *
 * Ranged keys (`name@range`) are raised too: every row in the floor's compatibility
 * bucket, so whichever range applies never resolves to the old floor. Only the value
 * moves; a rewritten key would read as a removed and an added row to the change check.
 * The bucket limit keeps another major's row where it is. A bare key has no such limit.
 *
 * @param {string} text - pnpm-workspace.yaml / ワークスペース設定
 * @param {string} pkg - Bumped package / 更新対象
 * @param {string} minVersion - New floor, `x.y.z` / 新しい下限
 * @returns {string} Updated text, or the same text when no row needs raising / 更新後の本文
 */
function raiseOverride(text, pkg, minVersion) {
  const floor = parseVersion(minVersion);
  const re = new RegExp(
    `^(\\s+['"]?${pkg.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}(@(?:[^'":>]|(?<=[ |@])>)+)?['"]?:\\s*)(['"]?)\\^(\\d+\\.\\d+\\.\\d+)(['"]?)\\s*$`,
  );
  return text
    .split(/(\r?\n)/)
    .map((line) => {
      const m = re.exec(line);
      const cur = m && parseVersion(m[4]);
      // m[2] is the range of a `name@range` key. `>` is a comparator only after `@`, a space or
      // `|`: a child name may start with a digit (`a@7>3d-engine`), so the next char cannot tell.
      return cur &&
        floor &&
        compareVersions(cur, floor) < 0 &&
        (!m[2] || bucketOf(cur) === bucketOf(floor))
        ? `${m[1]}${m[3]}^${minVersion}${m[5]}`
        : line;
    })
    .join('');
}

module.exports = { ROOT, SCOPES, ALLOWED_PATHS, unrelatedChanges, raiseOverride };
